/**
 * SessionManager 单测：会话生成/复用（F1 必报 reused）、文档轨迹 LRU(10)、
 * 会话 TTL 惰性清扫、会话数上限（F4）、已读清单上限（F5）、document_id 生成。
 */
import { describe, expect, it } from "vitest";
import { CONFIG } from "../../src/config.js";
import { makeDocumentId, type Session, SessionManager } from "../../src/session/sessionManager.js";
import { buildSearchIndex } from "../../src/search/searchIndex.js";
import type { DocState, RenderedOutline } from "../../src/types.js";

const EMPTY_OUTLINE: RenderedOutline = {
  entries: [],
  totalEntries: 0,
  presentation: { form: "tree", folded_below_level: null, encoding: "json" },
};

function fakeDoc(i: number): DocState {
  const documentId = `doc-${String(i).padStart(2, "0")}`;
  return {
    documentId,
    parsed: {
      documentId,
      absPath: `/abs/path/doc${i}.md`,
      mtimeMs: i,
      sizeBytes: 10,
      title: `doc${i}`,
      mode: "structured",
      source: "",
      totalTokens: 0,
      roots: [],
      index: new Map(),
      lineStarts: [0],
      outline: EMPTY_OUTLINE,
      search: buildSearchIndex([], "", [0]),
      weightBytes: 0,
      lastAccess: Date.now(),
    },
    readHistory: [],
    historyTruncated: false,
    lastAccess: Date.now(),
  };
}

const sessionOf = (mgr: SessionManager, id?: string): Session => mgr.getOrCreate(id).session;

describe("会话生成与复用", () => {
  it("不传 session_id 自动生成，格式 sess-<12 hex>", () => {
    const mgr = new SessionManager();
    expect(sessionOf(mgr).id).toMatch(/^sess-[0-9a-f]{12}$/);
  });

  it("传入已存在的 session_id 复用同一会话（reused=true）", () => {
    const mgr = new SessionManager();
    const first = mgr.getOrCreate();
    const second = mgr.getOrCreate(first.session.id);
    expect(second.reused).toBe(true);
    expect(second.session.id).toBe(first.session.id);
    expect(mgr.sessionCount).toBe(1);
  });

  it("F1：传入未知 session_id 不复活——新 id + reused=false（调用方据此发 notice）", () => {
    const mgr = new SessionManager();
    const got = mgr.getOrCreate("sess-000000000000");
    expect(got.reused).toBe(false);
    expect(got.session.id).not.toBe("sess-000000000000");
    expect(mgr.sessionCount).toBe(1);
  });

  it("未复用但没传 id（首次调用）不算异常路径：只新建", () => {
    const mgr = new SessionManager();
    expect(mgr.getOrCreate().reused).toBe(false);
  });
});

describe("文档轨迹 LRU（容量 perSessionDocLimit）", () => {
  it("超过上限淘汰最久未访问的", () => {
    const mgr = new SessionManager();
    const session = sessionOf(mgr);
    for (let i = 0; i < CONFIG.perSessionDocLimit + 1; i++) mgr.putDoc(session, fakeDoc(i));
    expect(session.docs.size).toBe(CONFIG.perSessionDocLimit);
    expect(session.docs.get("doc-00")).toBeUndefined(); // 最旧被淘汰
    expect(session.docs.get("doc-10")).toBeDefined(); // 最新保留
  });

  it("get 触碰会更新 LRU 顺序，被触碰的免于淘汰", () => {
    const mgr = new SessionManager();
    const session = sessionOf(mgr);
    for (let i = 0; i < CONFIG.perSessionDocLimit; i++) mgr.putDoc(session, fakeDoc(i));
    session.docs.get("doc-00"); // 触碰最旧的
    mgr.putDoc(session, fakeDoc(100)); // 挤掉次旧的 doc-01
    expect(session.docs.get("doc-00")).toBeDefined();
    expect(session.docs.get("doc-01")).toBeUndefined();
  });

  it("每个 session 的 LRU 相互独立", () => {
    const mgr = new SessionManager();
    const s1 = sessionOf(mgr);
    const s2 = sessionOf(mgr);
    mgr.putDoc(s1, fakeDoc(1));
    expect(s2.docs.size).toBe(0);
  });
});

describe("TTL 惰性清扫", () => {
  it("过期会话被 sweep 删除，未过期保留", () => {
    const mgr = new SessionManager();
    const keep = sessionOf(mgr);
    const stale = sessionOf(mgr);
    stale.lastAccess = Date.now() - CONFIG.sessionTtlMs - 60_000;
    expect(mgr.sweep()).toBe(1);
    expect(mgr.getSession(stale.id)).toBeUndefined();
    expect(mgr.getSession(keep.id)).toBeDefined();
  });

  it("恰好到达 TTL 边界（未超时）不清理", () => {
    const mgr = new SessionManager();
    const s = sessionOf(mgr);
    s.lastAccess = Date.now() - CONFIG.sessionTtlMs; // 未"超过"
    expect(mgr.sweep()).toBe(0);
  });
});

describe("F4：进程级会话数上限", () => {
  it("超过 sessionCountLimit 即淘汰最久未访问的会话", () => {
    const mgr = new SessionManager();
    const created: Session[] = [];
    for (let i = 0; i < CONFIG.sessionCountLimit + 2; i++) created.push(sessionOf(mgr));
    expect(mgr.sessionCount).toBe(CONFIG.sessionCountLimit);
    expect(mgr.getSession(created[0]!.id)).toBeUndefined(); // 最早的被挤掉
    expect(mgr.getSession(created[created.length - 1]!.id)).toBeDefined(); // 最新的保留
  });

  it("上限内不淘汰；被访问过的会话优先保留", () => {
    const mgr = new SessionManager();
    const a = sessionOf(mgr);
    const b = sessionOf(mgr);
    b.lastAccess = Date.now() - 5; // 明确让 b 成为最久未访问（同一毫秒内创建会打平）
    for (let i = 0; i < CONFIG.sessionCountLimit - 1; i++) sessionOf(mgr);
    expect(mgr.getSession(a.id)).toBeDefined();
    expect(mgr.getSession(b.id)).toBeUndefined();
  });
});

describe("F5：已读清单上限", () => {
  it("超出 readHistoryLimit 丢最旧并标注截断（不再无界增长）", () => {
    const mgr = new SessionManager();
    const doc = fakeDoc(1);
    for (let i = 0; i < CONFIG.readHistoryLimit + 10; i++) {
      mgr.recordRead(doc, { line: i + 1, upto: i + 1, title: `节${i}` });
    }
    expect(doc.readHistory).toHaveLength(CONFIG.readHistoryLimit);
    expect(doc.readHistory[doc.readHistory.length - 1]).toEqual({
      line: CONFIG.readHistoryLimit + 10,
      upto: CONFIG.readHistoryLimit + 10,
      title: `节${CONFIG.readHistoryLimit + 9}`,
    });
    expect(doc.readHistory.some((h) => h.line === 1)).toBe(false); // 最旧的已丢
    expect(doc.historyTruncated).toBe(true);
  });

  it("重复读同一节（同一行号区间）不增长、不标注截断（裁定 25：把手按 line+upto 去重）", () => {
    const mgr = new SessionManager();
    const doc = fakeDoc(1);
    const handle = { line: 7, upto: 12, title: "甲" };
    for (let i = 0; i < 5; i++) mgr.recordRead(doc, handle);
    expect(doc.readHistory).toEqual([handle]);
    expect(doc.historyTruncated).toBe(false);
  });
});

describe("document_id 生成", () => {
  it("同输入同输出，不同输入不同输出", () => {
    expect(makeDocumentId("/a.md", 1, 100)).toBe(makeDocumentId("/a.md", 1, 100));
    expect(makeDocumentId("/a.md", 1, 100)).not.toBe(makeDocumentId("/a.md", 2, 100));
    expect(makeDocumentId("/a.md", 1, 100)).not.toBe(makeDocumentId("/b.md", 1, 100));
    expect(makeDocumentId("/a.md", 1, 100)).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("F3：缓存计数", () => {
  it("初值全 0 且 snapshot 是副本（外部改不动内部账）", () => {
    const mgr = new SessionManager();
    expect(mgr.cacheStats()).toEqual({ hits: 0, misses: 0, rebuilds: 0, evictions: 0 });
    const snap = mgr.cacheStats();
    snap.hits = 99;
    expect(mgr.cacheStats().hits).toBe(0);
  });
});
