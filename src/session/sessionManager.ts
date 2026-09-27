/**
 * 会话状态管理（设计 §4.3 + M2.5 §7.2）：
 * - per session_id 一个 Session；会话内文档条目是**阅读轨迹**（LRU capacity=10），解析产物在进程级 ParseCache 里共享
 * - 会话 TTL 30 分钟 + 进程级会话数上限（F4，反模式 7 要求两者皆有），均惰性清扫，无后台定时器
 * - 传入未知的 session_id 不复活旧会话，新建并回报 reused=false（F1：调用方必须把它写成 notice）
 */
import { createHash, randomBytes } from "node:crypto";
import { CONFIG } from "../config.js";
import { AccessPolicy } from "../accessPolicy.js";
import { ParseCache } from "./parseCache.js";
import type { CacheStats, DocState, SectionHandle } from "../types.js";

export class LRUCache<V> {
  private map = new Map<string, V>();

  constructor(private readonly capacity: number) {
    if (capacity < 1) throw new Error("LRU capacity 必须 ≥ 1");
  }

  get(key: string): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.touch(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.touch(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  /** 按 key 删除（不改变其它条目顺序） */
  delete(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }

  /** 从旧到新的插入序 */
  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  private touch(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
  }
}

export interface Session {
  id: string;
  createdAt: number;
  lastAccess: number;
  /** 会话内文档条目（轨迹），LRU 上限 = perSessionDocLimit */
  docs: LRUCache<DocState>;
  /** §3.1.5 规则 2：不带 path 的 section/search 在此文档内解析 */
  focusDocumentId?: string;
}

export function newSessionId(): string {
  return `sess-${randomBytes(6).toString("hex")}`;
}

/** document_id = sha256(absPath + mtimeMs + size) 前 12 位（PRD §4.2） */
export function makeDocumentId(absPath: string, mtimeMs: number, size: number): string {
  return createHash("sha256").update(`${absPath}\n${mtimeMs}\n${size}`).digest("hex").slice(0, 12);
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  /** 进程级解析缓存（裁定 2）：跨会话共享，生命周期短于会话 */
  readonly parseCache = new ParseCache();
  /** G3：访问边界（目录白名单 + 大小上限）。放在这里是因为它和解析缓存同属进程级运行态；
   * 测试一律显式传 configPath，免得开发者本人的 ~/.smartread/config.json 影响用例。 */
  readonly policy: AccessPolicy;

  constructor(options: { configPath?: string } = {}) {
    this.policy = new AccessPolicy(options.configPath);
  }

  /**
   * F1：返回 `{ session, reused }`。调用方传了 id 而 reused=false ⇒ 会话不存在或已过期，
   * 必须写进 notices——静默换新会让 Agent 一直以为旧 id 上的阅读状态还在。
   */
  getOrCreate(sessionId?: string): { session: Session; reused: boolean } {
    if (sessionId !== undefined) {
      const existing = this.sessions.get(sessionId);
      if (existing) {
        existing.lastAccess = Date.now();
        return { session: existing, reused: true };
      }
    }
    const session: Session = {
      id: newSessionId(),
      createdAt: Date.now(),
      lastAccess: Date.now(),
      docs: new LRUCache<DocState>(CONFIG.perSessionDocLimit),
    };
    this.sessions.set(session.id, session);
    this.evictOverflowSessions();
    return { session, reused: false };
  }

  getSession(sessionId: string): Session | undefined {
    const session = this.sessions.get(sessionId);
    if (session) session.lastAccess = Date.now();
    return session;
  }

  /** PRD §3.1.4：status 不带 session_id 时回最近访问的会话（无会话则返回 undefined 由调用方兜） */
  mostRecentSession(): Session | undefined {
    let best: Session | undefined;
    for (const [, session] of this.sessions) {
      if (!best || session.lastAccess > best.lastAccess) best = session;
    }
    return best;
  }

  getDoc(session: Session, documentId: string): DocState | undefined {
    return session.docs.get(documentId);
  }

  putDoc(session: Session, state: DocState): void {
    session.docs.set(state.documentId, state);
  }

  /** F2：文件改动后清退旧版本条目（否则白占 LRU 槽，且文档清单/status 出现同路径两条） */
  deleteDoc(session: Session, documentId: string): void {
    session.docs.delete(documentId);
    if (session.focusDocumentId === documentId) session.focusDocumentId = undefined;
  }

  /** F5：已读清单只留最近 N 条，超出即丢最旧并标注截断（防长会话无界增长）。
   *  条目是可抄把手（裁定 25）：有序去重按行号区间判等——同一节的把手必然同区间 */
  recordRead(doc: DocState, handle: SectionHandle): void {
    if (!doc.readHistory.some((h) => h.line === handle.line && h.upto === handle.upto)) {
      doc.readHistory.push(handle);
    }
    while (doc.readHistory.length > CONFIG.readHistoryLimit) {
      doc.readHistory.shift();
      doc.historyTruncated = true;
    }
  }

  /** TTL 惰性清扫：每次请求入口调用，删除超时会话并顺带回收空闲的解析条目 */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, session] of [...this.sessions]) {
      if (now - session.lastAccess > CONFIG.sessionTtlMs) {
        this.sessions.delete(id);
        removed++;
      }
    }
    this.parseCache.sweepIdle(now);
    return removed;
  }

  /** F4：会话数超上限时淘汰最久未访问（TTL 管时间、上限管体量，反模式 7 要求两者皆有） */
  private evictOverflowSessions(): void {
    while (this.sessions.size > CONFIG.sessionCountLimit) {
      let oldest: Session | undefined;
      for (const session of this.sessions.values()) {
        if (!oldest || session.lastAccess < oldest.lastAccess) oldest = session;
      }
      if (!oldest) return;
      this.sessions.delete(oldest.id);
    }
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /** F3：status 暴露的缓存指标（口径＝进程级解析缓存，见 IMPL F 组） */
  cacheStats(): CacheStats {
    return this.parseCache.snapshot();
  }
}
