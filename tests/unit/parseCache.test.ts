/**
 * 进程级解析缓存单测（设计 §10 裁定 2）：TTL 与字节预算两道闸并用、同路径旧版本清退、
 * 记账（hits/misses/rebuilds/evictions）自洽。
 */
import { describe, expect, it } from "vitest";
import { CONFIG } from "../../src/config.js";
import { makeDocVersion, parseCacheKey, parsedWeight, ParseCache } from "../../src/session/parseCache.js";
import { buildSearchIndex } from "../../src/search/searchIndex.js";
import type { ParsedDoc, RenderedOutline } from "../../src/types.js";

const EMPTY_OUTLINE: RenderedOutline = {
  entries: [],
  totalEntries: 0,
  presentation: { form: "tree", folded_below_level: null, encoding: "json" },
};

function fakeParsed(absPath: string, mtimeMs: number, weightBytes = 1024): ParsedDoc {
  const docVersion = `${absPath}@${mtimeMs}`;
  return {
    docVersion,
    absPath,
    // 单测里的假路径不进 realpath：docKey 直接取入参，同路径同键的语义不变
    docKey: absPath,
    mtimeMs,
    sizeBytes: 10,
    charCount: 0,
    lineCount: 1,
    title: absPath,
    structureLevel: "full",
    encoding: "utf-8",
    source: "",
    totalBytes: 0,
    roots: [],
    index: new Map(),
    paragraphSpans: [],
    lineStarts: [0],
    outline: EMPTY_OUTLINE,
    search: buildSearchIndex([], "", [0]),
    weightBytes,
    lastAccess: 0,
  };
}

describe("ParseCache：命中与空闲 TTL", () => {
  it("同 key 取回同一份产物（跨会话共享的就是这个引用）", () => {
    const cache = new ParseCache();
    const doc = fakeParsed("/a.md", 1);
    cache.put(parseCacheKey("/a.md", "mtime:1\n10"), doc);
    expect(cache.get(parseCacheKey("/a.md", "mtime:1\n10"))).toBe(doc);
    expect(cache.get(parseCacheKey("/a.md", "mtime:2\n10"))).toBeUndefined(); // mtime 变 ⇒ 键变，无需失效通道
  });

  it("空闲超过 parseCacheTtlMs ⇒ 当次取不到并计入 evictions", () => {
    const cache = new ParseCache();
    const key = parseCacheKey("/a.md", "mtime:1\n10");
    cache.put(key, fakeParsed("/a.md", 1), 1_000);
    const ttl = CONFIG.parseCacheTtlMs;
    expect(cache.get(key, 1_000 + ttl)).toBeDefined(); // 恰好到期未超时
    const before = cache.snapshot().evictions;
    expect(cache.get(key, 1_000 + ttl * 2 + 1)).toBeUndefined(); // 距上一次访问已超 TTL
    expect(cache.snapshot().evictions).toBe(before + 1);
  });

  it("命中会刷新空闲时钟（活跃文档不会被 TTL 掐掉）", () => {
    const cache = new ParseCache();
    const key = parseCacheKey("/a.md", "mtime:1\n10");
    cache.put(key, fakeParsed("/a.md", 1), 0);
    cache.get(key, CONFIG.parseCacheTtlMs); // 触碰
    expect(cache.get(key, CONFIG.parseCacheTtlMs * 2 - 1)).toBeDefined();
  });

  it("sweepIdle 一次回收全部空闲条目", () => {
    const cache = new ParseCache();
    cache.put(parseCacheKey("/a.md", "mtime:1\n1"), fakeParsed("/a.md", 1), 0);
    cache.put(parseCacheKey("/b.md", "mtime:1\n1"), fakeParsed("/b.md", 1), 0);
    cache.put(parseCacheKey("/c.md", "mtime:1\n1"), fakeParsed("/c.md", 1), CONFIG.parseCacheTtlMs);
    expect(cache.sweepIdle(CONFIG.parseCacheTtlMs * 2)).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.weightBytes).toBe(fakeParsed("/c.md", 1).weightBytes);
  });
});

describe("ParseCache：字节预算闸（与 TTL 并用）", () => {
  it("超预算即按最久未访问淘汰，账本不为负", () => {
    const cache = new ParseCache();
    const big = Math.floor(CONFIG.parseCacheByteBudget * 0.6);
    cache.put("k1", fakeParsed("/1.md", 1, big));
    cache.put("k2", fakeParsed("/2.md", 1, big)); // 挤掉 k1
    expect(cache.size).toBe(1);
    expect(cache.get("k1")).toBeUndefined();
    expect(cache.get("k2")).toBeDefined();
    expect(cache.weightBytes).toBeLessThanOrEqual(CONFIG.parseCacheByteBudget);
    expect(cache.weightBytes).toBeGreaterThan(0);
  });

  it("淘汰数计入 evictions", () => {
    const cache = new ParseCache();
    const big = Math.floor(CONFIG.parseCacheByteBudget * 0.6);
    cache.put("k1", fakeParsed("/1.md", 1, big));
    cache.put("k2", fakeParsed("/2.md", 1, big));
    expect(cache.snapshot().evictions).toBe(1);
  });

  it("单条就超预算 ⇒ 淘汰自己、不缓存（字节闸不许被一条击穿）", () => {
    const cache = new ParseCache();
    cache.put("k1", fakeParsed("/huge.md", 1, CONFIG.parseCacheByteBudget + 1));
    expect(cache.size).toBe(0);
    expect(cache.get("k1")).toBeUndefined();
    expect(cache.weightBytes).toBe(0);
    expect(cache.snapshot().evictions).toBe(1);
  });

  it("超大条目进来 ⇒ 先按最久未访问清掉别人、最后清掉自己，缓存被冲空", () => {
    const cache = new ParseCache();
    cache.put("k1", fakeParsed("/1.md", 1, 1024));
    cache.put("k2", fakeParsed("/huge.md", 1, CONFIG.parseCacheByteBudget + 1));
    expect(cache.size).toBe(0);
    expect(cache.weightBytes).toBe(0);
    expect(cache.snapshot().evictions).toBe(2);
  });

  it("同 key 覆写 put 不重复累计 weightBytes，且能正确增减字节账", () => {
    const cache = new ParseCache();
    cache.put("k1", fakeParsed("/1.md", 1, 2000), 100);
    expect(cache.weightBytes).toBe(2000);
    cache.put("k1", fakeParsed("/1.md", 1, 3500), 200);
    expect(cache.size).toBe(1);
    expect(cache.weightBytes).toBe(3500);
    expect(cache.snapshot().evictions).toBe(0);
    cache.put("k1", fakeParsed("/1.md", 1, 500), 300);
    expect(cache.size).toBe(1);
    expect(cache.weightBytes).toBe(500);
  });

  it("同 key 覆写 put 将条目刷新到 LRU 队尾（超预算时先淘汰更久未访问的条目）", () => {
    const cache = new ParseCache();
    const chunk = Math.floor(CONFIG.parseCacheByteBudget * 0.4);
    cache.put("k1", fakeParsed("/1.md", 1, chunk), 100);
    cache.put("k2", fakeParsed("/2.md", 1, chunk), 200);
    // 覆写 k1 应将其刷新到队尾，此时 k2 成为最久未访问条目
    cache.put("k1", fakeParsed("/1.md", 1, chunk), 300);
    expect(cache.weightBytes).toBe(chunk * 2);
    // 再放入 k3 触发超预算淘汰：应淘汰 k2 而保留 k1 与 k3
    cache.put("k3", fakeParsed("/3.md", 1, chunk), 400);
    expect(cache.get("k2", 400)).toBeUndefined();
    expect(cache.get("k1", 400)).toBeDefined();
    expect(cache.get("k3", 400)).toBeDefined();
    expect(cache.weightBytes).toBe(chunk * 2);
  });
});

describe("ParseCache：版本更替与记账", () => {
  it("同一路径写入新版本 ⇒ 旧版本立即清退并记 rebuild（不再为旧结构占内存）", () => {
    const cache = new ParseCache();
    cache.put(parseCacheKey("/a.md", "mtime:1\n10"), fakeParsed("/a.md", 1, 500));
    expect(cache.size).toBe(1);
    cache.put(parseCacheKey("/a.md", "mtime:2\n20"), fakeParsed("/a.md", 2, 500));
    expect(cache.size).toBe(1);
    const stats = cache.snapshot();
    expect(stats.rebuilds).toBe(1);
    expect(stats.evictions).toBe(1);
  });

  it("hits/misses 由装载路径记账，snapshot 是副本", () => {
    const cache = new ParseCache();
    cache.recordHit();
    cache.recordMiss();
    cache.recordMiss();
    expect(cache.snapshot()).toEqual({ hits: 1, misses: 2, rebuilds: 0, evictions: 0 });
    const snap = cache.snapshot();
    snap.hits = 99;
    expect(cache.snapshot().hits).toBe(1);
  });

  it("clear 把字节账归零（测试与进程收尾用）", () => {
    const cache = new ParseCache();
    cache.put("k", fakeParsed("/a.md", 1, 4096));
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.weightBytes).toBe(0);
  });
});

describe("ParseCache.grow：惰性补建词表后的增量字节记账", () => {
  it("条目在表内时同步累加自身与缓存总 weightBytes；非正增量无操作", () => {
    const cache = new ParseCache();
    const doc = fakeParsed("/a.md", 1, 1000);
    cache.put("k1", doc);
    cache.grow(doc, 0);
    cache.grow(doc, -50);
    expect(doc.weightBytes).toBe(1000);
    expect(cache.weightBytes).toBe(1000);

    cache.grow(doc, 600);
    expect(doc.weightBytes).toBe(1600);
    expect(cache.weightBytes).toBe(1600);
  });

  it("增量跨过 parseCacheByteBudget 时立即按 LRU 淘汰最久未访问条目", () => {
    const cache = new ParseCache();
    const half = Math.floor(CONFIG.parseCacheByteBudget * 0.45);
    const oldDoc = fakeParsed("/old.md", 1, half);
    const activeDoc = fakeParsed("/active.md", 1, half);
    cache.put("k-old", oldDoc, 100);
    cache.put("k-active", activeDoc, 200);
    expect(cache.size).toBe(2);

    // activeDoc 惰性补建词表后总账超预算 ⇒ 淘汰队首的 k-old，保留 k-active
    cache.grow(activeDoc, Math.floor(CONFIG.parseCacheByteBudget * 0.2));
    expect(cache.get("k-old", 200)).toBeUndefined();
    expect(cache.get("k-active", 200)).toBe(activeDoc);
    expect(cache.weightBytes).toBe(activeDoc.weightBytes);
    expect(cache.weightBytes).toBeLessThanOrEqual(CONFIG.parseCacheByteBudget);
    expect(cache.snapshot().evictions).toBe(1);
  });

  it("已清退或未入表的条目调用 grow 只更新自身权重，不污染缓存总账", () => {
    const cache = new ParseCache();
    const orphan = fakeParsed("/orphan.md", 1, 1000);
    cache.grow(orphan, 500);
    expect(orphan.weightBytes).toBe(1500);
    expect(cache.weightBytes).toBe(0);
  });
});

describe("parsedWeight：字节闸的输入", () => {
  it("两个维度各自单调，原文按两字节/码元 + 每节点固定开销", () => {
    expect(parsedWeight(100, 0)).toBe(200);
    expect(parsedWeight(100, 2)).toBeGreaterThan(parsedWeight(100, 1));
    expect(parsedWeight(200, 1)).toBeGreaterThan(parsedWeight(100, 1));
  });
});

describe("makeDocVersion 生成（裁定 30；2026-10-02 裁定 31 补回——原钉子在 sessionManager.test.ts，随会话层删除时一并消失）", () => {
  it("同材料同戳、异材料异戳、异路径异戳，12 位 hex", () => {
    expect(makeDocVersion("/a.md", "mtime:1\n100")).toBe(makeDocVersion("/a.md", "mtime:1\n100"));
    expect(makeDocVersion("/a.md", "mtime:1\n100")).not.toBe(makeDocVersion("/a.md", "mtime:2\n100"));
    expect(makeDocVersion("/a.md", "mtime:1\n100")).not.toBe(makeDocVersion("/b.md", "mtime:1\n100"));
    expect(makeDocVersion("/a.md", "mtime:1\n100")).toMatch(/^[0-9a-f]{12}$/);
  });

  it("缓存键携带同一份版本材料：材料变 ⇒ 键与戳一起变（裁定 30：两者永不脱节）", () => {
    const material = "mtime:1\n100";
    expect(parseCacheKey("/a.md", material)).toContain(material);
    expect(parseCacheKey("/a.md", "mtime:2\n100")).not.toBe(parseCacheKey("/a.md", material));
  });
});
