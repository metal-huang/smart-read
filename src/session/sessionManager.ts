/**
 * 会话状态管理（设计 §4.3）：
 * - per session_id 一个 Session；session 内文档桶为 LRU(capacity=10)
 * - TTL 30min，惰性清扫（router 入口每请求调用 sweep()），无后台定时器
 * - 传入未知的 session_id 时生成新 id（不复活旧会话）
 */
import { createHash, randomBytes } from "node:crypto";
import { CONFIG } from "../config.js";
import type { DocState } from "../types.js";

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

  /** 获取或创建会话；传入的 id 未知时不复活，生成新 id（响应中回传让 Agent 更新） */
  getOrCreate(sessionId?: string): Session {
    if (sessionId !== undefined) {
      const existing = this.sessions.get(sessionId);
      if (existing) {
        existing.lastAccess = Date.now();
        return existing;
      }
    }
    const session: Session = {
      id: newSessionId(),
      createdAt: Date.now(),
      lastAccess: Date.now(),
      docs: new LRUCache<DocState>(CONFIG.perSessionDocLimit),
    };
    this.sessions.set(session.id, session);
    return session;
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

  /** TTL 惰性清扫：每次请求入口调用，删除超时会话 */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, session] of this.sessions) {
      if (now - session.lastAccess > CONFIG.sessionTtlMs) {
        this.sessions.delete(id);
        removed++;
      }
    }
    return removed;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }
}
