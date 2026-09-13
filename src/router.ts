/**
 * Action Router（设计 §4.4）。
 * M1：overview 返回 mock 结构树 + hint；read_section/search/status 返回占位信封。
 * M1 已真实实现：session 创建/复用、TTL sweep、LRU 行为。
 * 错误策略：业务失败走 in-band 信封（M3 起落地嗅探），此处不向协议层抛业务异常。
 */
import { resolve } from "node:path";
import {
  makeEnvelope,
  overviewHints,
  readSectionHint,
  searchHint,
  statusHint,
} from "./envelope.js";
import {
  makeDocumentId,
  type Session,
  SessionManager,
} from "./session/sessionManager.js";
import type { Action, DocSummary, Envelope, SmartReadArgs } from "./types.js";

/** 大纲树节点的 wire 格式（PRD §3.3；与内部 SectionNode 的 camelCase 区分） */
export interface SectionWire {
  section_id: string;
  title: string;
  level: number;
  line_range: [number, number];
  token_estimate: number;
  summary_preview: string;
  children_count: number;
}

/** M1 mock：与 PRD §3.3 示例同构的迷你结构树（M2 由 structureParser + sectionIndexer 替换） */
function mockTree(): SectionWire[] {
  return [
    {
      section_id: "s-架构总览",
      title: "# 第一章 架构总览",
      level: 1,
      line_range: [1, 120],
      token_estimate: 2400,
      summary_preview: "本章介绍系统三层架构与数据流……",
      children_count: 1,
    },
    {
      section_id: "s-架构总览--服务划分",
      title: "## 1.1 服务划分",
      level: 2,
      line_range: [10, 60],
      token_estimate: 900,
      summary_preview: "服务划分原则与边界……",
      children_count: 0,
    },
  ];
}

async function handleOverview(args: SmartReadArgs, session: Session, sessions: SessionManager): Promise<Envelope> {
  const absPath = resolve(args.path);
  const documentId = makeDocumentId(absPath, 0, 0); // M1 mock：不含 mtime/size，M3 接入 stat 后做失效检测

  const tree = mockTree();
  const payload = {
    file_meta: {
      path: absPath,
      format: "markdown",
      size_bytes: 0, // M1 mock
      total_tokens_estimate: 21000, // M1 mock
    },
    structure: {
      total_sections: tree.length,
      max_depth: 2,
      tree,
    },
    reading_guide:
      "本文档共 2 个章节、约 21000 tokens。建议使用 read_section + depth 参数渐进读取；若需定位特定内容，使用 search。",
  };

  // 会话真实登记文档（LRU 桶生效）；解析结果 M2 起填充
  sessions.putDoc(session, {
    documentId,
    absPath,
    mtimeMs: 0,
    mode: "structured",
    source: "",
    roots: [],
    index: new Map(),
    readHistory: [],
    lastAccess: Date.now(),
  });

  return makeEnvelope({
    sessionId: session.id,
    documentId,
    mode: "structured",
    payload,
    nextActionsHint: overviewHints(tree[0]!.section_id),
    notices: ["M1 mock 响应：结构树为占位数据，M2 接入真实解析"],
  });
}

function handleStatus(session: Session): Envelope {
  const docs: DocSummary[] = [];
  // 先快照再取值：LRUCache.get 的 touch（delete+set）会在迭代中重排 Map，
  // 直接对 keys() 迭代会让迭代器永不收敛（无限循环 → OOM）
  const keys = Array.from(session.docs.keys());
  for (const key of keys) {
    const doc = session.docs.get(key);
    if (!doc) continue;
    docs.push({
      document_id: doc.documentId,
      path: doc.absPath,
      mode: doc.mode,
      read_history: doc.readHistory,
      current_focus: doc.currentFocus,
    });
  }
  return makeEnvelope({
    sessionId: session.id,
    mode: "structured",
    payload: { session_id: session.id, documents: docs },
    nextActionsHint: [readSectionHint("<section_id>"), searchHint()],
  });
}

function placeholderEnvelope(session: Session, action: Action, milestone: string): Envelope {
  return makeEnvelope({
    sessionId: session.id,
    mode: "structured",
    payload: { pending: true },
    nextActionsHint: [statusHint()],
    notices: [`action=${action} 将在 ${milestone} 实现（M1 占位响应）`],
  });
}

export async function handleSmartRead(args: SmartReadArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep(); // 惰性 TTL 清扫（设计 §2.1）
  const session = sessions.getOrCreate(args.session_id);
  const action: Action = args.action ?? "overview";
  switch (action) {
    case "overview":
      return handleOverview(args, session, sessions);
    case "read_section":
      return placeholderEnvelope(session, action, "M2");
    case "search":
      return placeholderEnvelope(session, action, "M4");
    case "status":
      return handleStatus(session);
  }
}
