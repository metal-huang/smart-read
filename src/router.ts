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
  outlineFromLineHint,
  searchHint,
  sectionHint,
  sectionOffsetHint,
  sectionUsageHint,
  statusHint,
  unfoldHint,
} from "./envelope.js";
import { makeDocumentId, type Session, SessionManager } from "./session/sessionManager.js";
import { parseCacheKey, parsedWeight } from "./session/parseCache.js";
import { parseStructure } from "./pipeline/structureParser.js";
import { detect } from "./pipeline/formatDetector.js";
import { buildLineStarts, indexSections } from "./pipeline/sectionIndexer.js";
import {
  LINE_TRUNC_MARK,
  paginateOutline,
  renderOutline,
  renderOutlineLines,
  type OutlineLimits,
  type OutlineWindow,
} from "./pipeline/outlineRender.js";
import { scoreStructure } from "./pipeline/structureScorer.js";
import { readSection } from "./pipeline/sectionReader.js";
import { estimateTokens } from "./tokenEstimator.js";
import type {
  DocListing,
  DocState,
  DocSummary,
  Envelope,
  IndexedNode,
  Mode,
  OutlineArgs,
  ParsedDoc,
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

/** 主题线索：首个根标题纯文本（剥 "# " 前缀），无标题时用文件名——降级也不丢"这是在讲什么" */
function deriveTitle(roots: IndexedNode[], absPath: string, mode: Mode): string {
  // 降级/纯文本的"根标题"是我们生成的段落组标签（「（段落组 1）」），拿它当文档名等于冒充（裁定 19）
  if (mode !== "structured") return basename(absPath);
  const first = roots[0];
  if (!first) return basename(absPath);
  // 同 plainTitle：roots[0] 由 remark 的 heading 节点给出，这里只剥它行首的井号，不用正则判定结构
  // eslint-disable-next-line smart-read/no-regex-markdown -- 输入已是 AST 认定的标题文本，仅剥显示前缀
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

/**
 * F1：调用方带了 session_id 却没复用 ⇒ 必须写进 notices（PRD §4.2）。
 * 静默换新会让 Agent 一直拿旧 id 调用，阅读轨迹在它不知情时被丢掉。
 */
function staleSessionNotice(requested: string | undefined, session: Session): string | undefined {
  if (requested === undefined || requested === session.id) return undefined;
  return `传入的 session_id ${requested} 不存在或已过期（${Math.round(CONFIG.sessionTtlMs / 60000)} 分钟无访问），已新建会话 ${session.id}，此前阅读状态未保留`;
}

/**
 * F1：任何出口都补上"会话未复用"说明。业务失败信封更要带——Agent 拿旧 id 重试时，
 * 若只看到"会话尚无焦点文档"而不知道会话被换过，会一直往新会话上要旧状态。
 * token_estimate 只按 payload 计量（§3.2-3），事后追加 notices 不影响该数字。
 */
function withSessionNotice(envelope: Envelope, notice: string | undefined): Envelope {
  if (!notice || envelope.notices?.includes(notice)) return envelope;
  return { ...envelope, notices: [...(envelope.notices ?? []), notice] };
}

/** §3.1.5 规则 3：焦点缺失 / 坐标查无 → 列会话内文档清单供带 path 重试 */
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
    if (doc) documents.push({ path: doc.parsed.absPath, title: doc.parsed.title, document_id: doc.documentId });
  }
  const hintPath = opts.focusPath ?? documents[0]?.path ?? "<markdown 文件路径>";
  const hints =
    documents.length > 0
      ? [
          outlineHint(hintPath),
          `smart_read_${tool === "smart_read_search" ? "search" : "section"}(..., path='<上列某文档>')`,
        ]
      : [outlineHint(hintPath)];
  return makeEnvelope({
    tool,
    sessionId: session.id,
    documentId: opts.documentId,
    mode: "plain_text",
    modeReason: reason,
    payload: { requested: opts.requested, documents },
    nextActionsHint: hints,
  });
}

type Loaded =
  { ok: true; doc: DocState; changed: boolean; cacheHit: boolean; parseMs: number } | { ok: false; envelope: Envelope };

/** 解析一份文档 → 进程级共享的解析产物（设计 §3.2-2：全文 BPE 只在这里付一次） */
function buildParsedDoc(
  absPath: string,
  documentId: string,
  mtimeMs: number,
  sizeBytes: number,
  source: string,
  firstLineInToc: boolean,
): { doc: ParsedDoc; parseMs: number } {
  const t0 = performance.now();
  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const totalTokens = estimateTokens(source);
  const indexed = indexSections(parse);
  const mode = empty ? "plain_text" : indexed.mode;
  const score = empty ? undefined : scoreStructure(parse, totalTokens);
  const doc: ParsedDoc = {
    documentId,
    absPath,
    mtimeMs,
    sizeBytes,
    title: deriveTitle(indexed.roots, absPath, mode),
    mode,
    modeReason: empty ? "空文件，无可读内容" : indexed.modeReason,
    source,
    totalTokens,
    roots: indexed.roots,
    index: indexed.index,
    lineStarts: buildLineStarts(source),
    score,
    frontmatter: parse.frontmatter,
    frontmatterRaw: parse.frontmatterRaw,
    // 折叠后的呈现序列随文档版本缓存：翻页请求因此只付窗口成本（设计 §4.2-6）
    // 呈现序列随文档缓存：开关（裁定 21）取的是进程启动时读定的 config，故缓存不会跨开关串味
    outline: renderOutline(indexed.roots, score, totalTokens, {
      degraded: mode === "degraded_summary",
      firstLineInToc,
    }),
    weightBytes: parsedWeight(source.length, indexed.index.size),
    lastAccess: Date.now(),
  };
  return { doc, parseMs: Math.round((performance.now() - t0) * 100) / 100 };
}

/**
 * 装载文档（PRD §4.2 + 裁定 2）：`stat` 定版本 → 进程级解析缓存 → 会话轨迹。
 * 命中解析缓存时**连文件都不读**（documentId 只依赖 mtime/size）；文件被改则键变，
 * 旧版本条目由缓存清退（记一次 rebuild），会话侧旧轨迹同批清退（F2）。
 */
async function loadDocByPath(
  session: Session,
  sessions: SessionManager,
  rawPath: string,
  tool: "smart_read_outline" | "smart_read_section" | "smart_read_search",
): Promise<Loaded> {
  const absPath = resolve(rawPath);
  // G3 白名单先于任何磁盘动作：越界路径连"存在与否"都不去探测
  const denied = sessions.policy.checkPath(absPath);
  if (denied) {
    return { ok: false, envelope: businessFailure(tool, session, denied, [outlineHint("<markdown 文件路径>")]) };
  }
  // G1 扩展名闸门同样在 stat 之前：非 Markdown 不必碰文件系统（.env / .py / .pdf 一律 Level 2）
  const byName = detect(absPath);
  if (!byName.ok) {
    return { ok: false, envelope: businessFailure(tool, session, byName.reason, [outlineHint("<markdown 文件路径>")]) };
  }
  let statResult;
  try {
    statResult = await stat(absPath);
  } catch {
    return {
      ok: false,
      envelope: businessFailure(tool, session, `文件不存在或不可访问: ${absPath}`, [
        outlineHint("<markdown 文件路径>"),
      ]),
    };
  }
  // G2 大小上限：用 stat 的字节数判定，超限**不读入内存**
  if (statResult.size > sessions.policy.maxFileSizeBytes) {
    return {
      ok: false,
      envelope: businessFailure(
        tool,
        session,
        `文件 ${statResult.size} 字节，超过上限 ${sessions.policy.maxFileSizeBytes} 字节：${absPath}。已拒读（不载入内存）；请拆分成小文件，或在 ${sessions.policy.configPath} 调大 maxFileSizeBytes`,
        [outlineHint("<更小的 markdown 文件路径>")],
      ),
    };
  }

  const documentId = makeDocumentId(absPath, statResult.mtimeMs, statResult.size);
  const cacheKey = parseCacheKey(absPath, statResult.mtimeMs, statResult.size);
  let parsed: ParsedDoc;
  let cacheHit: boolean;
  let parseMs = 0;
  const cached = sessions.parseCache.get(cacheKey);
  if (cached) {
    sessions.parseCache.recordHit();
    parsed = cached;
    cacheHit = true;
  } else {
    sessions.parseCache.recordMiss();
    cacheHit = false;
    let bytes: Buffer;
    try {
      bytes = await readFile(absPath);
    } catch {
      return {
        ok: false,
        envelope: businessFailure(tool, session, `文件读取失败: ${absPath}`, [outlineHint(absPath)]),
      };
    }
    // G1 魔数嗅探 + BOM 剥离（BOM 留着会让首行标题变成 "\uFEFF# 标题"，D 组保真与文档头识别一起破）
    const sniffed = detect(absPath, bytes);
    if (!sniffed.ok) {
      return {
        ok: false,
        envelope: businessFailure(tool, session, sniffed.reason, [outlineHint("<markdown 文件路径>")]),
      };
    }
    const built = buildParsedDoc(
      absPath,
      documentId,
      statResult.mtimeMs,
      statResult.size,
      bytes.toString("utf8").replace(/^\uFEFF/, ""),
      sessions.policy.convenience.outlineFirstLineEnabled,
    );
    parsed = built.doc;
    parseMs = built.parseMs;
    sessions.parseCache.put(cacheKey, parsed);
  }

  // 同路径不同版本 = 文件被外部修改（notices 提示 Agent 刷新，PRD §4.2）
  let changed = false;
  const staleKeys: string[] = [];
  const keys = Array.from(session.docs.keys());
  for (const key of keys) {
    const existing = session.docs.get(key);
    if (existing && existing.parsed.absPath === absPath && existing.documentId !== documentId) {
      changed = true;
      staleKeys.push(key);
    }
  }
  for (const key of staleKeys) sessions.deleteDoc(session, key);

  const trajectory = sessions.getDoc(session, documentId);
  const doc: DocState = trajectory ?? {
    documentId,
    parsed,
    readHistory: [],
    historyTruncated: false,
    lastAccess: Date.now(),
  };
  doc.parsed = parsed; // 轨迹指向缓存里的那一份，同版本全进程只存一个解析产物
  doc.lastAccess = Date.now();
  sessions.putDoc(session, doc);
  session.focusDocumentId = documentId;
  return { ok: true, doc, changed, cacheHit, parseMs };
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
      envelope: unresolvedFailure(
        tool,
        session,
        "会话尚无焦点文档，请先调用 smart_read_outline 打开文档，或本次请求带上 path",
      ),
    };
  }
  const loaded = await loadDocByPath(session, sessions, focus.parsed.absPath, tool);
  if (loaded.ok) return loaded;
  // 焦点文档已不可访问（被删/被移）：仍按 §3.1.5 规则 3 回文档清单语义
  return {
    ok: false,
    envelope: unresolvedFailure(tool, session, `焦点文档当前不可访问：${focus.parsed.absPath}`),
  };
}

/**
 * 文档头出口（设计 §6.1 + 裁定 19：名片与大纲在响应体里分家）。
 * 与 `file_meta`（文件的物理事实）、`structure`（大纲）平级的顶层字段，三键：
 * 挑出的单行键值 / 整段原文 / **被切掉的字符数**。封顶各记各账，互不挤占；
 * 超限不许静默切——只报"是否截断"不算可见，丢失量必须自己站在字段里。
 */
function frontmatterField(
  p: ParsedDoc,
): { fields: Record<string, unknown>; raw?: string; raw_omitted_chars: number } | undefined {
  const raw = p.frontmatterRaw;
  if (!p.frontmatter && !raw) return undefined;
  let given = raw;
  let omitted = 0;
  const limit = CONFIG.frontmatterRawCharLimit;
  if (raw && raw.length > limit) {
    const cut = raw.lastIndexOf("\n", limit);
    given = raw.slice(0, cut > 0 ? cut : limit);
    omitted = raw.length - given.length;
  }
  return {
    fields: p.frontmatter ?? {},
    ...(given && given.trim().length > 0 ? { raw: given } : {}),
    raw_omitted_chars: omitted,
  };
}

export async function handleOutline(args: OutlineArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const { session } = sessions.getOrCreate(args.session_id);
  const staleSession = staleSessionNotice(args.session_id, session);
  const loaded = await loadDocByPath(session, sessions, args.path, "smart_read_outline");
  if (!loaded.ok) return withSessionNotice(loaded.envelope, staleSession);
  const { doc, changed, cacheHit, parseMs } = loaded;

  // 管线顺序钉死：先按评分折叠出呈现序列（已随文档缓存），再在序列上截窗（裁定 11）
  const limits: OutlineLimits = { maxBytes: CONFIG.outlineWindowMaxBytes, maxLines: CONFIG.outlineWindowMaxLines };
  const firstLineChars = sessions.policy.convenience.outlineFirstLineChars;
  const build = (window: OutlineWindow) =>
    outlineEnvelope({
      doc,
      session,
      changed,
      cacheHit,
      window,
      fromLine: args.outline_from_line,
      firstLineChars,
      parseMs,
    });
  const first = paginateOutline(doc.parsed.outline.entries, args.outline_from_line, limits, firstLineChars);
  const firstEnvelope = build(first);
  // 主闸量的是**整次响应**的字节（裁定 22），而信封其余部分（名片原文、评分、指南、hint）不随窗口变：
  // 撞闸时把这部分真实开销从字节闸里扣掉、重装一次。第二次 paginate 只会更少不会更多，故无需迭代。
  const firstBytes = Buffer.byteLength(JSON.stringify(firstEnvelope), "utf8");
  if (firstBytes <= limits.maxBytes) return withSessionNotice(firstEnvelope, staleSession);
  const reserve = firstBytes - Buffer.byteLength(renderOutlineLines(first.entries, firstLineChars), "utf8");
  const second = paginateOutline(
    doc.parsed.outline.entries,
    args.outline_from_line,
    {
      ...limits,
      maxBytes: limits.maxBytes - reserve,
    },
    firstLineChars,
  );
  return withSessionNotice(build(second), staleSession);
}

/** 大纲响应的组装。撞过字节闸的响应会走两次（handleOutline 的回校），所以它必须是无副作用的纯函数 */
interface OutlineResponseInput {
  doc: DocState;
  session: Session;
  changed: boolean;
  cacheHit: boolean;
  window: OutlineWindow;
  fromLine?: number;
  firstLineChars?: number;
  parseMs?: number;
}

function outlineEnvelope({
  doc,
  session,
  changed,
  cacheHit,
  window,
  fromLine,
  firstLineChars,
  parseMs,
}: OutlineResponseInput): Envelope {
  const p = doc.parsed;
  const rendered = p.outline;
  const degraded = p.mode === "degraded_summary";
  const totalSections = rendered.totalEntries;
  const totalTokens = p.totalTokens;
  const pagingNote = window.truncated
    ? `本窗之后还差 ${window.remaining_entries} 条目录（呈现序列共 ${rendered.entries.length} 条、全文 ${totalSections} 节），续读用 ${outlineFromLineHint(
        p.absPath,
        window.next_outline_from_line ?? 1,
      )}。`
    : "";

  const payload = {
    file_meta: {
      path: p.absPath,
      format: "markdown",
      size_bytes: p.sizeBytes, // stat 的真实字节数（此前用 source.length 是字符数，中文文档会偏小）
      total_tokens_estimate: totalTokens,
    },
    // 裁定 19：名片与文件物理事实分家——它不是"文件的属性"，是"文档在讲什么"的免费线索
    frontmatter: frontmatterField(p),
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(p.roots),
      truncated: window.truncated,
      // 裁定 22⑤：游标与下钻入口同一个坐标系——都是源文件行号，从 1 数
      next_outline_from_line: window.next_outline_from_line,
      remaining_entries: window.remaining_entries,
      presentation: rendered.presentation,
      // 裁定 20：大纲的对外载体是 Markdown 目录行（一行一条，井号来自原文，尾注 {起-止 子节数 规模}）
      outline: renderOutlineLines(window.entries, firstLineChars),
    },
    // 降级模式必带：伪目录不能把"这是在讲什么"弄丢（裁定 4）
    doc_meta: degraded || p.mode === "plain_text" ? { title: p.title } : undefined,
    structure_quality: p.score
      ? { score: p.score.score, strategy_hint: p.score.strategy_hint, metrics: p.score.metrics }
      : undefined,
    reading_guide: degraded
      ? `本文档未检测到标题结构，已按段落分组（${totalSections} 组）。建议使用 smart_read_section 逐 chunk 阅读，或使用 smart_read_search 定位内容。${pagingNote}`
      : `本文档共 ${totalSections} 个章节、约 ${totalTokens} tokens。建议使用 smart_read_section + depth 参数渐进读取；若需定位特定内容，使用 smart_read_search。${pagingNote}`,
  };

  const hints: string[] = [];
  if (window.truncated && window.next_outline_from_line !== null) {
    hints.push(outlineFromLineHint(p.absPath, window.next_outline_from_line));
  }
  hints.push(
    ...(window.entries.length > 0 ? outlineHints(window.entries[0].line_range) : [searchHint(), statusHint()]),
  );
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint());

  const notices: string[] = [];
  if (changed) notices.push("文件已被修改，结构已重新解析");
  if (fromLine !== undefined && rendered.entries.length > 0 && window.entries.length === 0) {
    const lastLine = rendered.entries[rendered.entries.length - 1].line_range[0];
    notices.push(`outline_from_line=${fromLine} 越过目录最后一条（起于第 ${lastLine} 行），本次无内容`);
  }
  if (p.mode === "plain_text" && p.modeReason) notices.push(p.modeReason);
  return makeEnvelope({
    tool: "smart_read_outline",
    sessionId: session.id,
    documentId: doc.documentId,
    mode: p.mode,
    modeReason: p.modeReason,
    payload,
    nextActionsHint: hints,
    notices: notices.length > 0 ? notices : undefined,
    cacheHit,
    path: p.absPath,
    sizeBytes: p.sizeBytes,
    continueOffset: window.next_outline_from_line ?? undefined,
    parseMs,
    presentation: `${rendered.presentation.form}/${rendered.presentation.encoding}`,
    score: p.score?.score,
  });
}

/** 行号 → 章节：落在哪一节就取哪一节，多层嵌套时取最深的那一节（裁定 20 的"锚点"语义） */
function sectionAtLine(roots: IndexedNode[], line: number): IndexedNode | undefined {
  let best: IndexedNode | undefined;
  const walk = (nodes: IndexedNode[]): void => {
    for (const node of nodes) {
      const [start, end] = node.lineRange;
      if (line >= start && line <= end) {
        best = node;
        walk(node.children);
      }
    }
  };
  walk(roots);
  return best;
}

/**
 * 标题归一（裁定 24）：调用方从目录那一行抄回来的标题可能带井号、带截断尾巴、带首尾空白。
 * 节点侧按 `level` 剥它该带的那几个井号——井号数量是 mdast 给的真值，不去正则猜结构；
 * setext 标题本就不带井号，剥不上就原样用。
 */
function normalizeHeading(raw: string, ownHashes = ""): string {
  let t = raw.trim();
  if (t.endsWith(LINE_TRUNC_MARK)) t = t.slice(0, -LINE_TRUNC_MARK.length).trim();
  if (ownHashes !== "") {
    if (t.startsWith(ownHashes)) t = t.slice(ownHashes.length).trim();
  } else {
    let i = 0;
    while (i < t.length && t[i] === "#") i++;
    t = t.slice(i).trim();
  }
  return t;
}

const nodeHeading = (node: IndexedNode): string => normalizeHeading(node.title, "#".repeat(node.level));

const headingLabel = (node: IndexedNode): string => `《${nodeHeading(node)}》第 ${node.lineRange[0]} 行`;

type Located = { node: IndexedNode; drift: string[] } | { miss: string };

/**
 * 定位一节（裁定 24）。标题优先、行号当校验：文件改动后标题比行号稳，而漂移恰恰是要报的东西。
 * 三态里的"漂移"不拒读——把新坐标写进 notices，要不要重取整份大纲由调用方判断。
 */
function locateSection(p: ParsedDoc, args: SectionArgs, documentId: string): Located {
  const drift: string[] = [];
  if (args.document_id !== undefined && args.document_id !== documentId) {
    drift.push(
      `你带的 document_id=${args.document_id} 与当前版本 ${documentId} 不符（文件在取目录后被改过），已按当前版本读取`,
    );
  }

  let node: IndexedNode | undefined;
  if (args.heading !== undefined) {
    const want = normalizeHeading(args.heading);
    if (want === "") return { miss: `heading 是空串：抄目录那一行的标题文本（不带井号也行），或改用 line=<起始行>` };
    const nodes = Array.from(p.index.values());
    const hits = nodes.filter((n) => {
      const have = nodeHeading(n);
      return have === want || have.startsWith(want) || want.startsWith(have);
    });
    if (hits.length === 0) {
      const loose = nodes.filter((n) => nodeHeading(n).includes(want)).slice(0, CONFIG.headingCandidateMax);
      return {
        miss: `《${want}》在 ${p.absPath} 的目录里没有匹配的节。${
          loose.length > 0 ? `相近的有：${loose.map(headingLabel).join("、")}。` : ""
        }要么照抄目录那一行的标题与行号，要么重取目录`,
      };
    }
    const exact = hits.filter((n) => nodeHeading(n) === want);
    let picked = exact.length > 0 ? exact : hits;
    if (picked.length > 1 && args.line !== undefined) {
      const byDistance = [...picked].sort(
        (a, b) => Math.abs(a.lineRange[0] - args.line!) - Math.abs(b.lineRange[0] - args.line!),
      );
      const nearest = byDistance[0]!;
      const runnerUp = byDistance[1]!;
      if (Math.abs(nearest.lineRange[0] - args.line) < Math.abs(runnerUp.lineRange[0] - args.line)) {
        picked = [nearest];
      }
    }
    if (picked.length > 1) {
      return {
        miss: `《${want}》在 ${p.absPath} 里命中 ${picked.length} 个同名节：${picked
          .slice(0, CONFIG.headingCandidateMax)
          .map(headingLabel)
          .join("、")}。把目录那一行的起始行号一起带上（line=…）来消歧，不替调用方猜一节出来`,
      };
    }
    node = picked[0]!;
  } else if (args.line !== undefined) {
    node = sectionAtLine(p.roots, args.line);
    if (!node) {
      const first = p.roots[0];
      const last = p.roots[p.roots.length - 1];
      const nearest =
        first && args.line < first.lineRange[0]
          ? `最小合法起始行是 ${first.lineRange[0]}（${headingLabel(first)}）`
          : last
            ? `最大可用起始行是 ${last.lineRange[0]}（${headingLabel(last)}）`
            : "本文档没有可定位的章节";
      return {
        miss: `第 ${args.line} 行不落在 ${p.absPath} 任何章节的行号范围内（全文 ${p.lineStarts.length} 行）。${nearest}——照抄目录那一行的标题与行号，或重取目录`,
      };
    }
  } else {
    return { miss: "heading 与 line 至少要给一个：照抄目录那一行的标题文本，或尾注 {起-止} 里的起始行" };
  }

  const [start, end] = node.lineRange;
  const stale: string[] = [];
  if (args.heading !== undefined && args.line !== undefined && args.line !== start) stale.push(`第 ${args.line} 行`);
  if (args.upto !== undefined && args.upto !== end) stale.push(`结束行 ${args.upto}`);
  if (stale.length > 0) {
    drift.push(
      `你给的坐标（${stale.join("、")}）与当前版本不符：《${nodeHeading(node)}》现在在 ${start}-${end} 行，已按新坐标返回`,
    );
  }
  return { node, drift };
}

export async function handleSection(args: SectionArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const { session } = sessions.getOrCreate(args.session_id);
  const staleSession = staleSessionNotice(args.session_id, session);
  const loaded = await resolveTarget("smart_read_section", args, session, sessions);
  if (!loaded.ok) return withSessionNotice(loaded.envelope, staleSession);
  const { doc, changed, cacheHit, parseMs } = loaded;
  const p = doc.parsed;

  const located = locateSection(p, args, doc.documentId);
  if ("miss" in located) {
    return withSessionNotice(
      unresolvedFailure("smart_read_section", session, located.miss, {
        requested: args.heading ?? String(args.line ?? ""),
        documentId: doc.documentId,
        focusPath: p.absPath,
      }),
      staleSession,
    );
  }
  const { node, drift } = located;

  const depth = args.depth ?? 0;
  const { payload, notices } = readSection(node, p.index, p.source, p.lineStarts, depth, args.content_offset);

  // 会话状态：已读列表有序去重（F5 有上限）+ 当前焦点（PRD §4.2），仍按内容寻址 id 记账
  sessions.recordRead(doc, node.id);
  doc.currentFocus = node.id;
  doc.lastAccess = Date.now();

  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [sectionOffsetHint(node.lineRange, payload.next_content_offset), searchHint()];
  } else if (node.children.length > 0) {
    hints = [sectionHint(node.children[0].lineRange), searchHint()];
  } else {
    hints = [statusHint()];
  }

  // 漂移不拒读（裁定 24）：正文照给，偏移与新坐标写在 notices 里，重不重取大纲由调用方判
  const allNotices = [...(changed ? ["文件已被修改，结构已重新解析"] : []), ...drift, ...notices];
  return withSessionNotice(
    makeEnvelope({
      tool: "smart_read_section",
      sessionId: session.id,
      documentId: doc.documentId,
      mode: p.mode,
      modeReason: p.modeReason,
      payload,
      nextActionsHint: hints,
      notices: allNotices.length > 0 ? allNotices : undefined,
      truncated: payload.truncated,
      cacheHit,
      path: p.absPath,
      sizeBytes: p.sizeBytes,
      continueOffset: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
      parseMs,
    }),
    staleSession,
  );
}

export async function handleSearch(args: SearchArgs, sessions: SessionManager): Promise<Envelope> {
  sessions.sweep();
  const { session } = sessions.getOrCreate(args.session_id);
  const staleSession = staleSessionNotice(args.session_id, session);
  const loaded = await resolveTarget("smart_read_search", args, session, sessions);
  if (!loaded.ok) return withSessionNotice(loaded.envelope, staleSession);
  const { doc, cacheHit, parseMs } = loaded;
  return withSessionNotice(
    makeEnvelope({
      tool: "smart_read_search",
      sessionId: session.id,
      documentId: doc.documentId,
      mode: doc.parsed.mode,
      payload: { pending: true, query: args.query },
      nextActionsHint: [statusHint()],
      notices: ["smart_read_search 将在 M4 实现（当前占位响应）"],
      cacheHit,
      path: doc.parsed.absPath,
      sizeBytes: doc.parsed.sizeBytes,
      parseMs,
    }),
    staleSession,
  );
}

export function handleStatus(args: StatusArgs, sessions: SessionManager): Envelope {
  sessions.sweep();
  let session: Session | undefined;
  let staleSession: string | undefined;
  if (args.session_id !== undefined) {
    const got = sessions.getOrCreate(args.session_id);
    session = got.session;
    staleSession = staleSessionNotice(args.session_id, got.session);
  } else {
    session = sessions.mostRecentSession();
  }
  if (!session || session.docs.size === 0) {
    return withSessionNotice(
      businessFailure(
        "smart_read_status",
        session ?? sessions.getOrCreate().session,
        "当前无阅读会话或会话内无文档，请先调用 smart_read_outline 打开文档",
        [outlineHint("<markdown 文件路径>")],
      ),
      staleSession,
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
      path: doc.parsed.absPath,
      mode: doc.parsed.mode,
      read_history: doc.readHistory,
      read_history_truncated: doc.historyTruncated,
      current_focus: doc.currentFocus,
    });
  }
  return withSessionNotice(
    makeEnvelope({
      tool: "smart_read_status",
      sessionId: session.id,
      mode: "structured",
      // F3：缓存指标是验证 A/F6 改造效果的现成观测面（口径＝进程级解析缓存）
      payload: {
        session_id: session.id,
        focus_document_id: session.focusDocumentId,
        documents: docs,
        cache_stats: sessions.cacheStats(),
      },
      nextActionsHint: [sectionUsageHint(), searchHint()],
    }),
    staleSession,
  );
}
