/**
 * 进程级解析缓存（设计 §10 裁定 2）：解析产物按 `docKey + 版本材料` 键控、跨调用共享（2026-10-02
 * 裁定 31 后会话层已退役，缓存是进程里唯一的共享态）。两道闸**并用**——
 * - TTL：自最后一次访问起算的空闲时长（产品判断：文档读完几分钟后很少再读）；
 * - 字节预算：管并发体量（单个巨型文档的解析产物可达数十 MB，TTL 管不住同时打开的文档数）。
 * 文件被改 ⇒ 版本材料变 ⇒ 键变（已知例外：mtime+size 均不变的改写——如「时间戳还原 + 同尺寸」——
 * 会撞键漏检，M2.5 设计 §7.2 已登记为接受的已知代价，2026-10-06 台账 P2-1 回改）；
 * 同一路径的旧版本条目在写入时清退，无需额外失效通道。
 */
import { createHash } from "node:crypto";
import { CONFIG } from "../config.js";
import type { CacheStats, ParsedDoc } from "../types.js";

/**
 * doc_version = sha256(docKey + 版本材料) 前 12 位（PRD §4.2，2026-10-02 裁定 30 的 CAS 版本戳）。
 * docKey 是物理身份键（pathIdentity.identityFromStat：stat 的 dev+ino，ino 缺失时退化回规范化
 * 路径键 identityKey，2026-10-06 复审修订），同一物理文件的变体拼法算出同一戳；
 * 版本材料分层（同日裁定）：mtimeNs 恰整秒 ⇒ 精度不可信 ⇒ 材料用全文内容哈希，否则用 mtimeNs+size。
 */
export function makeDocVersion(docKey: string, material: string): string {
  return createHash("sha256").update(`${docKey}\n${material}`).digest("hex").slice(0, 12);
}

/** 缓存键以 docKey（规范化路径键）+ 版本材料为身份：同一物理文件的变体拼法共享同一份解析产物；版本材料分层见 makeDocVersion */
export function parseCacheKey(docKey: string, material: string): string {
  return `${docKey}\n${material}`;
}

/**
 * 内存记账权重：原文按 UTF-16 两字节/码元，派生结构（索引/大纲/评分）按节点数粗估，
 * M4 起再加 search 索引：tf 词项条目（Map 槽 + 词串）×60、属主行映射与行清单 ×56、
 * 词表/df 每词两份 ×120（2026-09-26 审查返修补齐——只记词项时短行密集文档低估约 4 成）。
 * 它只服务字节闸的淘汰决策，是权重不是审计值——与真实占用的相对大小正确即可。
 */
export interface IndexWeight {
  /** 各节 tf 表的条目总数 */
  termEntries: number;
  /** 属主行映射的行数（lineOwner.size ≈ docs[].lines 总长） */
  lines: number;
  /** 全文词表大小（vocab 与 docFreq 各持一份词串） */
  vocabSize: number;
}

export function parsedWeight(sourceChars: number, nodes: number, index?: IndexWeight): number {
  return (
    sourceChars * 2 +
    nodes * 700 +
    (index === undefined ? 0 : index.termEntries * 60 + index.lines * 56 + index.vocabSize * 120)
  );
}

export class ParseCache {
  /** Map 插入序即 LRU 序：get/put 都把条目放到队尾 */
  private entries = new Map<string, ParsedDoc>();
  private bytes = 0;
  private stats: CacheStats = { hits: 0, misses: 0, rebuilds: 0, evictions: 0 };

  get(key: string, now = Date.now()): ParsedDoc | undefined {
    const doc = this.entries.get(key);
    if (!doc) return undefined;
    if (now - doc.lastAccess > CONFIG.parseCacheTtlMs) {
      this.drop(key); // 空闲到期：当场清退，不等字节闸
      return undefined;
    }
    doc.lastAccess = now;
    this.entries.delete(key);
    this.entries.set(key, doc);
    return doc;
  }

  put(key: string, doc: ParsedDoc, now = Date.now()): void {
    doc.lastAccess = now;
    this.entries.set(key, doc);
    this.bytes += doc.weightBytes;
    this.dropOtherVersions(doc.docKey, key);
    // 队首即最久未访问者；单条就超预算时队首正是刚放入的自己 ⇒ 淘汰自己、不缓存。
    // 刻意如此：字节闸的职责是管住并发体量，不让一条击穿它——巨型文档该在入口按
    // CONFIG.maxFileSizeBytes 拒，代价是这类文档每次读都重解析。
    while (this.bytes > CONFIG.parseCacheByteBudget) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  /** 命中/未命中由装载路径记账：只有它知道这次到底有没有重解析 */
  recordHit(): void {
    this.stats.hits++;
  }

  recordMiss(): void {
    this.stats.misses++;
  }

  /** 同一文档的其他版本立即清退（文件改了就别再为旧结构占内存），每清一条记一次重建；身份按 docKey 比，路径字符串变体不算两份 */
  private dropOtherVersions(docKey: string, keepKey: string): void {
    for (const [key, doc] of [...this.entries]) {
      if (key !== keepKey && doc.docKey === docKey) {
        this.drop(key);
        this.stats.rebuilds++;
      }
    }
  }

  private drop(key: string): void {
    const doc = this.entries.get(key);
    if (!doc) return;
    this.entries.delete(key);
    this.bytes -= doc.weightBytes;
    this.stats.evictions++;
  }

  /** 每请求入口顺带回收空闲条目（router 每请求一次） */
  sweepIdle(now = Date.now()): number {
    let removed = 0;
    for (const [key, doc] of [...this.entries]) {
      if (now - doc.lastAccess > CONFIG.parseCacheTtlMs) {
        this.drop(key);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  get weightBytes(): number {
    return this.bytes;
  }

  snapshot(): CacheStats {
    return { ...this.stats };
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
