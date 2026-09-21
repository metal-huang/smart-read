/**
 * 四个语义化工具的 handler（PRD §3.1、DESIGN M2.5 §11 第 0 步；AGENTS.md §2.1 禁止单工具 + action 路由）。
 *
 * 跨工具文档解析走 PRD §3.1.5 三规则：section_id 唯一性是 (文档, section_id) 二元组；
 * 带 path 锚定并置焦点，不带则在焦点文档内解析；解析失败回 in-band 信封 + 会话内文档清单。
 * 错误策略：业务失败走 in-band 信封，不向协议层抛业务异常。
 */
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CONFIG } from "./config.js";
import {
  makeEnvelope,
  outlineHint,
  outlineHints,
  outlineOffsetHint,
  searchHint,
  sectionHint,
  sectionOffsetHint,
  statusHint,
  unfoldHint,
} from "./envelope.js";
import { makeDocumentId, type Session, SessionManager } from "./session/sessionManager.js";
import { renderRowTable, type RowColumn } from "./rowTable.js";
import { parseStructure } from "./pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "./pipeline/sectionIndexer.js";
import { paginateOutline, renderOutline } from "./pipeline/outlineRender.js";
import { scoreStructure } from "./pipeline/structureScorer.js";
import { readSection } from "./pipeline/sectionReader.js";
import { estimateTokens, tokenEstimateMethod } from "./tokenEstimator.js";
import type {
  DocListing,
  DocState,
  DocSummary,
  Envelope,
  IndexedNode,
  OutlineArgs,
  OutlineEntry,
  SearchArgs,
  SectionArgs,
  StatusArgs,
  ToolName,
} from "./types.js";

/** 嵌套深度（根为 1），wire 的 structure.max_depth。与条目的 `level`（标题井号级）不同源 */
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

/** 大纲条目的行式列序（encoding=rows 时即 CSV 表头；列序即 schema，裁定 12④） */
const OUTLINE_COLUMNS: RowColumn<OutlineEntry>[] = [
  { header: "section_id", get: (e) => e.section_id },
  { header: "title", get: (e) => e.title },
  { header: "level", get: (e) => e.level },
  { header: "children_count", get: (e) => e.children_count },
  { header: "line_start", get: (e) => e.line_range[0] },
  { header: "line_end", get: (e) => e.line_range[1] },
  { header: "tokens", get: (e) => e.token_estimate },
  { header: "preview", get: (e) => e.summary_preview },
];

/** 主题线索：首个根标题纯文本（剥 "# " 前缀），无标题时用文件名——降级也不丢"这是在讲什么" */
function deriveTitle(roots: IndexedNode[], absPath: string): string {
  const first = roots[0];
  if (!first) return basename(absPath);
  const text = first.title.replace(/^#+\s*/, "").trim();
  return text.length > 0 ? text : basename(absPath);
}

function businessFailure(tool: ToolName, session: Session, reason: string, hints: string[]): Envelope {
  return makeEnvelope({
    tool,
    sessionId: session.id,
    mode: "plain_text",
    modeReason: reason,
    payload: null,
    nextActionsHint: hints,
  });
}

/** §3.1.5 规则 3：焦点缺失 / section_id 不在焦点文档内 → 列会话内文档清单供带 path 重试 */
function unresolvedFailure(
  tool: "smart_read_section" | "smart_read_search",
  session: Session,
  reason: string,
  opts: { requested?: string; documentId?: string; focusPath?: string } = {},
): Envelope {
  const documents: DocListing[] = [];
  const keys = Array.from(session.docs.keys());
  for (const key of keys) {
    const doc = session.docs.get(key);
    if (doc) documents.push({ path: doc.absPath, title: doc.title, document_id: doc.documentId });
  }
  const hintPath = opts.focusPath ?? documents[0]?.path ?? "<markdown 文件路径>";
  const hints =
    documents.length > 0
      ? [outlineHint(hintPath), `smart_read_${tool === "smart_read_search" ? "search" : "section"}(..., path='<上列某文档>')`]
      : [outlineHint(hintPath)];
  return makeEnvelope({
    tool,
    sessionId: session.id,
    documentId: opts.documentId,
    mode: "plain_text",
    modeReason: reason,
    payload: { requested_section_id: opts.requested, documents },
    nextActionsHint: hints,
  });
}

type Loaded =
  | { ok: true; doc: DocState; changed: boolean; cacheHit: boolean }
  | { ok: false; envelope: Envelope };

/** 读取 + 解析 + 缓存（mtime/size 参与 documentId，变化即失效重建；PRD §4.2） */
async function loadDocByPath(
  session: Session,
  sessions: SessionManager,
  rawPath: string,
  tool: "smart_read_outline" | "smart_read_section" | "smart_read_search",
): Promise<Loaded> {
  const absPath = resolve(rawPath);
  let statResult;
  try {
    statResult = await stat(absPath);
  } catch {
    return {
      ok: false,
      envelope: businessFailure(tool, session, `文件不存在或不可访问: ${absPath}`, [outlineHint("<markdown 文件路径>")]),
    };
  }
  let source: string;
  try {
    source = await readFile(absPath, "utf8");
  } catch {
    return { ok: false, envelope: businessFailure(tool, session, `文件读取失败: ${absPath}`, [outlineHint(absPath)]) };
  }

  const documentId = makeDocumentId(absPath, statResult.mtimeMs, statResult.size);
  const cached = sessions.getDoc(session, documentId);
  if (cached) {
    session.focusDocumentId = documentId;
    return { ok: true, doc: cached, changed: false, cacheHit: true };
  }

  // 同路径不同 id = 文件被外部修改（notices 提示 Agent 刷新，PRD §4.2）
  let changed = false;
  const staleKeys: string[] = [];
  const keys = Array.from(session.docs.keys());
  for (const key of keys) {
    const existing = session.docs.get(key);
    if (existing && existing.absPath === absPath && existing.documentId !== documentId) {
      changed = true;
      staleKeys.push(key);
    }
  }

  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const totalTokens = estimateTokens(source); // 全文只在此编码一次，随 DocState 缓存（设计 §3.2-2）
  const indexed = indexSections(parse);
  const mode = empty ? "plain_text" : indexed.mode;
  const modeReason = empty ? "空文件，无可读内容" : indexed.modeReason;
  const score = empty ? undefined : scoreStructure(parse, totalTokens);
  const doc: DocState = {
    documentId,
    absPath,
    title: deriveTitle(indexed.roots, absPath),
    mtimeMs: statResult.mtimeMs,
    mode,
    modeReason,
    source,
    totalTokens,
    roots: indexed.roots,
    index: indexed.index,
    lineStarts: buildLineStarts(source),
    score,
    frontmatter: parse.frontmatter,
    // 折叠后的呈现序列随文档版本缓存：翻页请求因此只付窗口成本（设计 §4.2-6）
    outline: renderOutline(indexed.roots, score, mode === "degraded_summary", totalTokens),
    readHistory: [],
    lastAccess: Date.now(),
  };
  sessions.putDoc(session, doc);
  // F2：旧版本条目不留存（否则白占缓存额度，且 status 对同一路径返回两条）
  for (const key of staleKeys) sessions.deleteDoc(session, key);
  session.focusDocumentId = documentId;
  return { ok: true, doc, changed, cacheHit: false };
}

/**
 * §3.1.5 规则 2：带 path 锚定该文档；不带 path 在焦点文档内解析。
 * 焦点文档条目仍在会话内 ⇒ 按其 absPath 走同一装载路径，文件改动/缓存重建对 Agent 透明。
 */
async function resolveTarget(
  tool: "smart_read_section" | "smart_read_search",
  args: { path?: string; session_id?: string },
  session: Session,
  sessions: SessionManager,
): Promise<Loaded> {
  if (args.path !== undefined) return loadDocByPath(session, sessions, args.path, tool);

  const focusId = session.focusDocumentId;
  const focus = focusId === undefined ? undefined : session.docs.get(focusId);
  if (!focus) {
    return {
      ok: false,
      envelope: unresolvedFailure(tool, session, "会话尚无焦点文档，请先调用 smart_read_outline 打开文档，或本次请求带上 path"),
    };
  }
  const loaded = await loadDocByPath(session, sessions, focus.absPath, tool);
  if (loaded.ok) return loaded;
  // 焦点文档已不可访问（被删/被移）：仍按 §3.1.5 规则 3 回文档清单语义
  return {
    ok: false,
    envelope: unresolvedFailure(tool, session, `焦点文档当前不可访问：${focus.absPath}`),
  };
}

export async function handleOutline(args: OutlineArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const session = sessions.getOrCreate(args.session_id);
  const loaded = await loadDocByPath(session, sessions, args.path, "smart_read_outline");
  if (!loaded.ok) return loaded.envelope;
  const { doc, changed, cacheHit } = loaded;

  const degraded = doc.mode === "degraded_summary";
  // 管线顺序钉死：先按评分折叠出呈现序列（已随文档缓存），再在序列上截窗（裁定 11）
  const rendered = doc.outline;
  const offset = args.outline_offset ?? 0;
  const window = paginateOutline(rendered.entries, CONFIG.overviewTokenBudget, offset);
  const beyondEnd = rendered.entries.length > 0 && offset >= rendered.entries.length;
  const table = renderRowTable(window.entries, OUTLINE_COLUMNS, rendered.entries.length);

  const totalSections = rendered.totalEntries;
  const totalTokens = doc.totalTokens;
  const pagingNote = window.truncated
    ? `本窗只含第 ${offset + 1}–${(window.next_outline_offset ?? 0)} 条（呈现序列共 ${rendered.entries.length} 条、全文 ${totalSections} 节），续读用 ${outlineOffsetHint(doc.absPath, window.next_outline_offset ?? 0)}。`
    : "";

  const payload = {
    file_meta: {
      path: doc.absPath,
      format: "markdown",
      size_bytes: doc.source.length, // 字节数 M3 接 stat.size 精确化；utf8 下此处为字符数
      total_tokens_estimate: totalTokens,
      token_estimate_method: tokenEstimateMethod(),
      // 文档头常含 description/tags，是 Agent 判断相关性的免费线索（设计 §6.1 可选增量）
      ...(doc.frontmatter ? { frontmatter: doc.frontmatter } : {}),
    },
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(doc.roots),
      truncated: window.truncated,
      next_outline_offset: window.next_outline_offset,
      presentation: rendered.presentation,
      tree: table.value,
    },
    // 降级模式必带：伪目录不能把"这是在讲什么"弄丢（裁定 4）
    doc_meta: degraded || doc.mode === "plain_text" ? { title: doc.title } : undefined,
    structure_quality: doc.score
      ? { score: doc.score.score, strategy_hint: doc.score.strategy_hint, metrics: doc.score.metrics }
      : undefined,
    reading_guide: degraded
      ? `本文档未检测到标题结构，已按段落分组（${totalSections} 组）。建议使用 smart_read_section 逐 chunk 阅读，或使用 smart_read_search 定位内容。${pagingNote}`
      : `本文档共 ${totalSections} 个章节、约 ${totalTokens} tokens。建议使用 smart_read_section + depth 参数渐进读取；若需定位特定内容，使用 smart_read_search。${pagingNote}`,
  };

  const hints: string[] = [];
  if (window.truncated && window.next_outline_offset !== null) {
    hints.push(outlineOffsetHint(doc.absPath, window.next_outline_offset));
  }
  hints.push(...(window.entries.length > 0 ? outlineHints(window.entries[0]!.section_id) : [searchHint(), statusHint()]));
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint());

  const notices: string[] = [];
  if (changed) notices.push("文件已被修改，结构已重新解析");
  if (beyondEnd) notices.push(`outline_offset=${offset} 超出呈现序列长度（共 ${rendered.entries.length} 条），本次无内容`);
  if (doc.mode === "plain_text" && doc.modeReason) notices.push(doc.modeReason);
  return makeEnvelope({
    tool: "smart_read_outline",
    sessionId: session.id,
    documentId: doc.documentId,
    mode: doc.mode,
    modeReason: doc.modeReason,
    payload,
    nextActionsHint: hints,
    notices: notices.length > 0 ? notices : undefined,
    cacheHit,
  });
}

export async function handleSection(args: SectionArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const session = sessions.getOrCreate(args.session_id);
  const loaded = await resolveTarget("smart_read_section", args, session, sessions);
  if (!loaded.ok) return loaded.envelope;
  const { doc, changed, cacheHit } = loaded;

  const node = doc.index.get(args.section_id);
  if (!node) {
    return unresolvedFailure("smart_read_section", session, `section_id 在焦点文档 ${doc.absPath} 内不存在: ${args.section_id}`, {
      requested: args.section_id,
      documentId: doc.documentId,
      focusPath: doc.absPath,
    });
  }

  const depth = args.depth ?? 0;
  const { payload, notices } = readSection(node, doc.index, doc.source, doc.lineStarts, depth, args.content_offset);

  // 会话状态：已读列表有序去重 + 当前焦点（PRD §4.2）
  if (!doc.readHistory.includes(args.section_id)) doc.readHistory.push(args.section_id);
  doc.currentFocus = args.section_id;
  doc.lastAccess = Date.now();

  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [sectionOffsetHint(args.section_id, payload.next_content_offset), searchHint()];
  } else if (node.children.length > 0) {
    hints = [sectionHint(node.children[0]!.id), searchHint()];
  } else {
    hints = [statusHint()];
  }

  const allNotices = changed ? ["文件已被修改，结构已重新解析", ...notices] : notices.length > 0 ? notices : undefined;
  return makeEnvelope({
    tool: "smart_read_section",
    sessionId: session.id,
    documentId: doc.documentId,
    mode: doc.mode,
    modeReason: doc.modeReason,
    payload,
    nextActionsHint: hints,
    notices: allNotices,
    truncated: payload.truncated,
    cacheHit,
  });
}

export async function handleSearch(args: SearchArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const session = sessions.getOrCreate(args.session_id);
  const loaded = await resolveTarget("smart_read_search", args, session, sessions);
  if (!loaded.ok) return loaded.envelope;
  const { doc, cacheHit } = loaded;
  return makeEnvelope({
    tool: "smart_read_search",
    sessionId: session.id,
    documentId: doc.documentId,
    mode: "structured",
    payload: { pending: true, query: args.query },
    nextActionsHint: [statusHint()],
    notices: ["smart_read_search 将在 M4 实现（当前占位响应）"],
    cacheHit,
  });
}

export function handleStatus(args: StatusArgs, sessions: SessionManager): Envelope {
  sessions.sweep();
  const session = args.session_id !== undefined ? sessions.getOrCreate(args.session_id) : sessions.mostRecentSession();
  if (!session || session.docs.size === 0) {
    return businessFailure(
      "smart_read_status",
      session ?? sessions.getOrCreate(),
      "当前无阅读会话或会话内无文档，请先调用 smart_read_outline 打开文档",
      [outlineHint("<markdown 文件路径>")],
    );
  }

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
    tool: "smart_read_status",
    sessionId: session.id,
    mode: "structured",
    payload: { session_id: session.id, focus_document_id: session.focusDocumentId, documents: docs },
    nextActionsHint: [sectionHint("<section_id>"), searchHint()],
  });
}
