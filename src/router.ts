/**
 * Action Router（设计 §4.4）。
 * M2：真实 overview（解析 + 稳定 id + 结构质量评分）与 read_section（depth/预算截断/续读）。
 * M3 起：格式嗅探/魔数拒绝；M4：search。
 * 错误策略：业务失败走 in-band 信封，不向协议层抛业务异常。
 */
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  makeEnvelope,
  overviewHints,
  readSectionHint,
  readSectionOffsetHint,
  searchHint,
  statusHint,
} from "./envelope.js";
import { makeDocumentId, type Session, SessionManager } from "./session/sessionManager.js";
import { parseStructure } from "./pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "./pipeline/sectionIndexer.js";
import { scoreStructure } from "./pipeline/structureScorer.js";
import { readSection } from "./pipeline/sectionReader.js";
import { estimateTokens, tokenEstimateMethod } from "./tokenEstimator.js";
import type { Action, DocState, DocSummary, Envelope, IndexedNode, Mode, SmartReadArgs } from "./types.js";

/** 大纲树节点的 wire 格式（PRD §3.3；与内部 SectionNode 的 camelCase 区分） */
export interface SectionWire {
  section_id: string;
  title: string;
  level: number;
  line_range: [number, number];
  token_estimate: number;
  summary_preview: string;
  children_count: number;
  children: SectionWire[];
}

function toWire(node: IndexedNode): SectionWire {
  return {
    section_id: node.id,
    title: node.title,
    level: node.level,
    line_range: node.lineRange,
    token_estimate: node.tokenEstimate,
    summary_preview: node.preview,
    children_count: node.children.length,
    children: node.children.map(toWire),
  };
}

function countSections(nodes: IndexedNode[]): number {
  let n = 0;
  const walk = (list: IndexedNode[]): void => {
    for (const node of list) {
      n++;
      walk(node.children);
    }
  };
  walk(nodes);
  return n;
}

function maxTreeDepth(nodes: IndexedNode[]): number {
  let max = 0;
  const walk = (list: IndexedNode[], depth: number): void => {
    for (const node of list) {
      if (depth > max) max = depth;
      walk(node.children, depth + 1);
    }
  };
  walk(nodes, 1);
  return max;
}

/** 业务失败 in-band 信封（协议层 200 成功，PRD §4.3） */
function businessFailure(session: Session, mode: Mode, reason: string, hints: string[]): Envelope {
  return makeEnvelope({
    sessionId: session.id,
    mode,
    modeReason: reason,
    payload: null,
    nextActionsHint: hints,
  });
}

type Loaded =
  | { ok: true; doc: DocState; changed: boolean }
  | { ok: false; envelope: Envelope };

/** 读取 + 解析 + 缓存（mtime/size 参与 documentId，变化即失效重建；PRD §4.2） */
async function loadDoc(args: SmartReadArgs, session: Session, sessions: SessionManager): Promise<Loaded> {
  const absPath = resolve(args.path);
  let statResult;
  try {
    statResult = await stat(absPath);
  } catch {
    return { ok: false, envelope: businessFailure(session, "plain_text", `文件不存在或不可访问: ${absPath}`, ["overview()"]) };
  }
  let source: string;
  try {
    source = await readFile(absPath, "utf8");
  } catch {
    return { ok: false, envelope: businessFailure(session, "plain_text", `文件读取失败: ${absPath}`, ["overview()"]) };
  }

  const documentId = makeDocumentId(absPath, statResult.mtimeMs, statResult.size);
  const cached = sessions.getDoc(session, documentId);
  if (cached) return { ok: true, doc: cached, changed: false };

  // 同路径不同 id = 文件被外部修改（notices 提示 Agent 刷新，PRD §4.2）
  let changed = false;
  const keys = Array.from(session.docs.keys());
  for (const key of keys) {
    const existing = session.docs.get(key);
    if (existing && existing.absPath === absPath && existing.documentId !== documentId) changed = true;
  }

  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const indexed = indexSections(parse);
  const doc: DocState = {
    documentId,
    absPath,
    mtimeMs: statResult.mtimeMs,
    mode: empty ? "plain_text" : indexed.mode,
    modeReason: empty ? "空文件，无可读内容" : indexed.modeReason,
    source,
    roots: indexed.roots,
    index: indexed.index,
    lineStarts: buildLineStarts(source),
    score: empty ? undefined : scoreStructure(parse),
    readHistory: [],
    lastAccess: Date.now(),
  };
  sessions.putDoc(session, doc);
  return { ok: true, doc, changed };
}

async function handleOverview(args: SmartReadArgs, session: Session, sessions: SessionManager): Promise<Envelope> {
  const loaded = await loadDoc(args, session, sessions);
  if (!loaded.ok) return loaded.envelope;
  const { doc, changed } = loaded;

  const tree = doc.roots.map(toWire);
  const totalSections = countSections(doc.roots);
  const totalTokens = estimateTokens(doc.source);
  const degraded = doc.mode === "degraded_summary";

  const payload = {
    file_meta: {
      path: doc.absPath,
      format: "markdown",
      size_bytes: doc.source.length, // 字节数 M3 接 stat.size 精确化；utf8 下此处为字符数
      total_tokens_estimate: totalTokens,
      token_estimate_method: tokenEstimateMethod(),
    },
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(doc.roots),
      tree,
    },
    structure_quality: doc.score
      ? { score: doc.score.score, strategy_hint: doc.score.strategy_hint, metrics: doc.score.metrics }
      : undefined,
    reading_guide: degraded
      ? "本文档未检测到标题结构，已按段落分组。建议使用 read_section 逐 chunk 阅读，或使用 search 定位内容。"
      : `本文档共 ${totalSections} 个章节、约 ${totalTokens} tokens。建议使用 read_section + depth 参数渐进读取；若需定位特定内容，使用 search。`,
  };

  const hints = doc.roots.length > 0 ? overviewHints(doc.roots[0]!.id) : [searchHint(), statusHint()];
  const notices = changed ? ["文件已被修改，结构已重新解析"] : doc.mode === "plain_text" ? [doc.modeReason ?? ""] : undefined;
  return makeEnvelope({
    sessionId: session.id,
    documentId: doc.documentId,
    mode: doc.mode,
    modeReason: doc.modeReason,
    payload,
    nextActionsHint: hints,
    notices,
  });
}

function handleReadSection(args: SmartReadArgs, session: Session, doc: DocState, changed: boolean): Envelope {
  const sectionId = args.section_id!;
  const node = doc.index.get(sectionId);
  if (!node) {
    return makeEnvelope({
      sessionId: session.id,
      documentId: doc.documentId,
      mode: "plain_text",
      modeReason: `section_id 不存在: ${sectionId}`,
      payload: { requested_section_id: sectionId, available_top_level: doc.roots.map((r) => r.id) },
      nextActionsHint: ["overview()"],
    });
  }

  const depth = args.depth ?? 0;
  const { payload, notices } = readSection(node, doc.index, doc.source, doc.lineStarts, depth, args.content_offset);

  // 会话状态：已读列表有序去重 + 当前焦点（PRD §4.2）
  if (!doc.readHistory.includes(sectionId)) doc.readHistory.push(sectionId);
  doc.currentFocus = sectionId;
  doc.lastAccess = Date.now();

  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [readSectionOffsetHint(sectionId, payload.next_content_offset), searchHint()];
  } else if (node.children.length > 0) {
    hints = [readSectionHint(node.children[0]!.id), searchHint()];
  } else {
    hints = [statusHint()];
  }

  const allNotices = changed ? ["文件已被修改，结构已重新解析", ...notices] : notices.length > 0 ? notices : undefined;
  return makeEnvelope({
    sessionId: session.id,
    documentId: doc.documentId,
    mode: doc.mode,
    modeReason: doc.modeReason,
    payload,
    nextActionsHint: hints,
    notices: allNotices,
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

export async function handleSmartRead(args: SmartReadArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep(); // 惰性 TTL 清扫（设计 §2.1）
  const session = sessions.getOrCreate(args.session_id);
  const action: Action = args.action ?? "overview";
  switch (action) {
    case "overview":
      return handleOverview(args, session, sessions);
    case "read_section": {
      if (args.section_id === undefined) {
        return businessFailure(session, "plain_text", "read_section 需要 section_id 参数", ["overview()"]);
      }
      const loaded = await loadDoc(args, session, sessions);
      if (!loaded.ok) return loaded.envelope;
      return handleReadSection(args, session, loaded.doc, loaded.changed);
    }
    case "search":
      return makeEnvelope({
        sessionId: session.id,
        mode: "structured",
        payload: { pending: true },
        nextActionsHint: [statusHint()],
        notices: ["action=search 将在 M4 实现（当前占位响应）"],
      });
    case "status":
      return handleStatus(session);
  }
}
