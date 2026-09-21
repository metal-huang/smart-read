/** SessionManager 单测：会话生成/复用、LRU(10) 淘汰、TTL 惰性清扫。 */
import { describe, expect, it } from "vitest";
import { CONFIG } from "../../src/config.js";
import {
  makeDocumentId,
  SessionManager,
} from "../../src/session/sessionManager.js";
import type { DocState } from "../../src/types.js";

function fakeDoc(i: number): DocState {
  return {
    documentId: `doc-${String(i).padStart(2, "0")}`,
    absPath: `/abs/path/doc${i}.md`,
    title: `doc${i}`,
    mtimeMs: i,
    mode: "structured",
    source: "",
    totalTokens: 0,
    roots: [],
    index: new Map(),
    lineStarts: [0],
    outline: { entries: [], totalEntries: 0, presentation: { form: "tree", folded_below_level: null, encoding: "json" } },
    readHistory: [],
    lastAccess: Date.now(),
  };
}

describe("会话生成与复用", () => {
  it("不传 session_id 自动生成，格式 sess-<12 hex>", () => {
    const mgr = new SessionManager();
    const s = mgr.getOrCreate();
    expect(s.id).toMatch(/^sess-[0-9a-f]{12}$/);
  });

  it("传入已存在的 session_id 复用同一会话", () => {
    const mgr = new SessionManager();
    const first = mgr.getOrCreate();
    const second = mgr.getOrCreate(first.id);
    expect(second.id).toBe(first.id);
    expect(mgr.sessionCount).toBe(1);
  });

  it("传入未知 session_id 不复活，生成新 id", () => {
    const mgr = new SessionManager();
    const s = mgr.getOrCreate("sess-000000000000");
    expect(s.id).not.toBe("sess-000000000000");
  });
});

describe("文档 LRU（容量 10）", () => {
  it("超过上限淘汰最久未访问的", () => {
    const mgr = new SessionManager();
    const session = mgr.getOrCreate();
    for (let i = 0; i < CONFIG.perSessionDocLimit + 1; i++) {
      mgr.putDoc(session, fakeDoc(i));
    }
    expect(session.docs.size).toBe(CONFIG.perSessionDocLimit);
    expect(session.docs.get("doc-00")).toBeUndefined(); // 最旧被淘汰
    expect(session.docs.get("doc-10")).toBeDefined(); // 最新保留
  });

  it("get 触碰会更新 LRU 顺序，被触碰的免于淘汰", () => {
    const mgr = new SessionManager();
    const session = mgr.getOrCreate();
    for (let i = 0; i < CONFIG.perSessionDocLimit; i++) {
      mgr.putDoc(session, fakeDoc(i));
    }
    session.docs.get("doc-00"); // 触碰最旧的
    mgr.putDoc(session, fakeDoc(100)); // 挤掉次旧的 doc-01
    expect(session.docs.get("doc-00")).toBeDefined();
    expect(session.docs.get("doc-01")).toBeUndefined();
  });

  it("每个 session 的 LRU 相互独立", () => {
    const mgr = new SessionManager();
    const s1 = mgr.getOrCreate();
    const s2 = mgr.getOrCreate();
    mgr.putDoc(s1, fakeDoc(1));
    expect(s2.docs.size).toBe(0);
  });
});

describe("TTL 惰性清扫", () => {
  it("过期会话被 sweep 删除，未过期保留", () => {
    const mgr = new SessionManager();
    const keep = mgr.getOrCreate();
    const stale = mgr.getOrCreate();
    // 模拟 stale 上次访问在 31 分钟前
    stale.lastAccess = Date.now() - CONFIG.sessionTtlMs - 60_000;
    const removed = mgr.sweep();
    expect(removed).toBe(1);
    expect(mgr.getSession(stale.id)).toBeUndefined();
    expect(mgr.getSession(keep.id)).toBeDefined();
  });

  it("恰好到达 TTL 边界（未超时）不清理", () => {
    const mgr = new SessionManager();
    const s = mgr.getOrCreate();
    s.lastAccess = Date.now() - CONFIG.sessionTtlMs; // 未"超过"
    expect(mgr.sweep()).toBe(0);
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
