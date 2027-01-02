/** smart_read_section 编排与响应组装。 */

import { CONFIG } from "../config.js";
import { attachDeliveryFacts, renderMcpDiagnostics, type PreambleFact } from "../deliveryDiagnostics.js";
import {
  buildEnvelope,
  outlineHint,
  outlineFromLineHint,
  searchHint,
  sectionHint,
  sectionOffsetHint,
  UNVERIFIED_VERSION_NOTICE,
  type DeliveredEnvelope,
  type EnvelopeInput,
} from "../envelope.js";
import {
  businessFailure,
  ensureDocWordTerms,
  finalizeEnvelope,
  unresolvedFailure,
  withLoadedDoc,
  type LoadedDocContext,
} from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import {
  coordinateDriftNotice,
  echoTitle,
  mismatchedCoordinate,
  nodeHeading,
  resolveByHeading,
  resolveByLine,
} from "../pipeline/headingMatch.js";
import { nextAfterSubtree, nextInDocOrder } from "../pipeline/treeNav.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { readPreamble, readSection, type ContentBudget, type ReadSectionPayload } from "../pipeline/sectionReader.js";
import { buildParagraphMap } from "../pipeline/paragraphMap.js";
import { type WordTokenizer } from "../util/text/wordTokenizer.js";
import {
  UNVERIFIED_DOC_VERSION,
  type Envelope,
  type IndexedNode,
  type ParagraphMap,
  type ParsedDoc,
  type SectionArgs,
} from "../types.js";

/** 有 paragraph_map 时附的防误读说明：clue 为逐字摘录片段，不是摘要，仅供定位。 */
const PARAGRAPH_MAP_NOTICE =
  "paragraph_map lists one locator per paragraph in this section: each clue is a verbatim snippet taken from that paragraph's own text (a bold phrase, link text, first sentence, or top word, in that priority order). These clues are NOT summaries; use them only to locate a paragraph, and read the delivered body to judge what a paragraph actually says";

type Located = { node: IndexedNode; notices: string[] } | { miss: string };

function locateSection(p: ParsedDoc, args: SectionArgs, versionSkipped = false): Located {
  const notices: string[] = [];
  const nodes = Array.from(p.index.values());

  // 协议层 zod schema 已保证 heading 与 section_line 至少提供其一
  const resolved =
    args.heading !== undefined ? resolveByHeading(p, nodes, args) : resolveByLine(p, nodes, args.section_line!);
  if (resolved.miss !== undefined) return { miss: resolved.miss };
  const node = resolved.node!;
  const wrong = mismatchedCoordinate(args, node.lineRange[0], node.lineRange[1]);
  if (wrong !== undefined) notices.push(coordinateDriftNotice(node, wrong, versionSkipped));
  return { node, notices };
}

interface SectionEnvelopeOptions {
  docVersion: string;
  payload: unknown;
  hints: string[];
  notices: string[];
  versionNotice?: string;
  anchorNotice?: string;
  truncated: boolean;
  cacheHit: boolean;
  continueCursor?: number;
  parseMs?: number;
}

/** section 两个出口（文头零散行 / 正常节）共用的纯输入构造；候选阶段不得提前写遥测。 */
function sectionEnvelopeInput(p: ParsedDoc, opts: SectionEnvelopeOptions): EnvelopeInput {
  // 顺序固定：非 UTF-8 解码公告置顶，随后是定位/续读/菜单 notice，末尾附加未比对声明与 cwd 锚定声明
  const notices = [
    ...(p.encodingNotice ? [p.encodingNotice] : []),
    ...opts.notices,
    ...(opts.versionNotice ? [opts.versionNotice] : []),
    ...(opts.anchorNotice ? [opts.anchorNotice] : []),
  ];
  return {
    tool: "smart_read_section",
    docVersion: opts.docVersion,
    structureLevel: p.structureLevel,
    structureLevelReason: p.structureLevelReason,
    payload: opts.payload,
    nextActionsHint: opts.hints,
    notices: notices.length > 0 ? notices : undefined,
    truncated: opts.truncated,
    cacheHit: opts.cacheHit,
    path: p.absPath,
    sizeBytes: p.sizeBytes,
    continueCursor: opts.continueCursor,
    parseMs: opts.parseMs,
  };
}

interface SectionCandidate {
  payload: ReadSectionPayload;
  input: EnvelopeInput;
  envelope: Envelope;
}

interface CalibrateContext {
  p: ParsedDoc;
  docVersion: string;
  initialBudget: ContentBudget;
}

/**
 * 整响应 40KB 字节闸回校：原始正文预算不含 JSON 转义与响应包装开销。
 * 仅当最终序列化超 CONFIG.outlineWindowMaxBytes 时按比例收紧正文 maxBytes 重建候选
 * （码元上限保持配置值不动，只作上界）；候选构造无副作用，最终交付响应在 finalizeDelivered 只记一次遥测。
 */
function calibrateSectionResponse(ctx: CalibrateContext, build: (budget: ContentBudget) => SectionCandidate): Envelope {
  const { p, docVersion, initialBudget } = ctx;
  let maxBytes = initialBudget.maxBytes;
  const buildFor = (): SectionCandidate => build({ maxBytes, maxCodepoints: initialBudget.maxCodepoints });
  let candidate = buildFor();
  const responseBytes = (): number => Buffer.byteLength(JSON.stringify(candidate.envelope), "utf8");

  for (let round = 0; round < 8 && responseBytes() > CONFIG.outlineWindowMaxBytes; round++) {
    if (candidate.payload.content_bytes <= 1 || maxBytes <= 1) break;
    const serializedContent = Buffer.byteLength(JSON.stringify(candidate.payload.content), "utf8");
    const excess = responseBytes() - CONFIG.outlineWindowMaxBytes;
    const allowedSerialized = Math.max(1, serializedContent - excess);
    const scaled = Math.max(1, Math.floor(candidate.payload.content_bytes * (allowedSerialized / serializedContent)));
    maxBytes = Math.max(1, Math.min(maxBytes - 1, candidate.payload.content_bytes - 1, scaled));
    candidate = buildFor();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes && maxBytes > 1) {
    maxBytes = 1;
    candidate = buildFor();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes) {
    return businessFailure(
      "smart_read_section",
      `Fixed response overhead exhausted the ${CONFIG.outlineWindowMaxBytes}-byte response budget; no partial content was returned. Use smart_read_outline to navigate smaller units`,
      [outlineHint(p.absPath)],
      { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
    );
  }
  return candidate.envelope;
}

interface SectionCandidateContext {
  p: ParsedDoc;
  node: IndexedNode;
  docVersion: string;
  depth: number;
  effectiveOffset: number | undefined;
  startHints: string[];
  locateNotices: string[];
  startNotices: string[];
  versionNotice?: string;
  cacheHit: boolean;
  parseMs?: number;
  anchorNotice?: string;
  /** paragraph_map 词频兜底用的词级切词器（复用 Runtime.tagTokenizer） */
  tokenizer: WordTokenizer;
  /** 文档级 df 材料（仅在第 4 档词频兜底时按需惰性构建并取回） */
  resolveWordDocFreq: () => ReadonlyMap<string, number>;
  /** 本次调用按需触发词频切词的增量耗时读取器 */
  wordTermsMs: () => number;
  docCount: number;
}

function sectionBaseHints(context: SectionCandidateContext, payload: ReadSectionPayload): string[] {
  const { p, node, docVersion, startHints } = context;
  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [
      sectionOffsetHint(p.absPath, node.lineRange, payload.next_content_offset, docVersion),
      // start_from_line 落进子节且本节同时被截断时，保留子节定位凭据
      ...startHints,
      searchHint(p.absPath),
    ];
  } else if (startHints.length > 0) {
    hints = [...startHints, searchHint(p.absPath)];
  } else if (node.children.length > 0) {
    const nxt = nextAfterSubtree(p.roots, node);
    hints = [
      sectionHint(p.absPath, node.children[0].lineRange, 0, docVersion),
      ...(nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : []),
      searchHint(p.absPath),
    ];
  } else {
    const nxt = nextInDocOrder(p.roots, node);
    hints = nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : [searchHint(p.absPath)];
  }

  return hints;
}

function sectionResponseHints(context: SectionCandidateContext, payload: ReadSectionPayload): string[] {
  const hints = sectionBaseHints(context, payload);
  if (!payload.children_truncated || payload.children_outline_from_line === null) return hints;
  // 恢复被省略子节的导航路径置于尾随 search 之前；正文续读与 start_from_line 提示保持原优先级
  const recovery = outlineFromLineHint(context.p.absPath, payload.children_outline_from_line, context.docVersion);
  const trailingSearch = hints.at(-1)?.startsWith("smart_read_search(") ?? false;
  hints.splice(trailingSearch ? hints.length - 1 : hints.length, 0, recovery);
  return hints;
}

function buildSectionCandidate(contentBudget: ContentBudget, context: SectionCandidateContext): SectionCandidate {
  const { p, node, docVersion, depth, effectiveOffset, cacheHit, parseMs } = context;
  const read = readSection(node, p.index, p.source, p.lineStarts, depth, effectiveOffset, contentBudget);
  const notices = [...read.notices];
  let payload = read.payload;

  // 平铺超长节段落线索菜单：仅在本节被预算截断且无真子节、非降级段落组时附上；按节 id 随文档版本缓存
  if (payload.truncated && node.children.length === 0 && !node.meta.isChunk) {
    const cache = (p.paragraphMapCache ??= new Map<string, ParagraphMap | undefined>());
    if (!cache.has(node.id)) {
      cache.set(
        node.id,
        buildParagraphMap(
          p.source,
          p.lineStarts,
          {
            startLine: node.lineRange[0],
            endLine: node.meta.directEndLine,
            tokenizer: context.tokenizer,
            resolveWordDocFreq: context.resolveWordDocFreq,
            docCount: context.docCount,
          },
          p.paragraphSpans,
        ),
      );
    }
    const paragraphMap = cache.get(node.id);
    if (paragraphMap) {
      payload = { ...payload, paragraph_map: paragraphMap };
      notices.push(PARAGRAPH_MAP_NOTICE);
    }
  }

  const input = sectionEnvelopeInput(p, {
    docVersion,
    payload,
    hints: sectionResponseHints(context, payload),
    notices: [...context.locateNotices, ...context.startNotices, ...notices],
    versionNotice: context.versionNotice,
    anchorNotice: context.anchorNotice,
    truncated: payload.truncated,
    cacheHit,
    continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
    parseMs: Math.round(((parseMs ?? 0) + context.wordTermsMs()) * 100) / 100,
  });
  return { payload, input, envelope: buildEnvelope(input) };
}

/**
 * start_from_line → content_offset：计算落点行所在段落的起点在片段文本里的偏移，
 * 使切点落在段落边界；落点位于片段首段时偏移为 0（无截头）。
 */
function paragraphStartOffset(
  source: string,
  lineStarts: number[],
  spanStartLine: number,
  spanEndLine: number,
  targetLine: number,
): { offset: number; paraLine: number } {
  const span = sliceLines(source, lineStarts, spanStartLine, spanEndLine);
  const rel = lineStarts[targetLine - 1] - lineStarts[spanStartLine - 1];
  // 段间隔同时兼容 LF（\n\n）与 CRLF（\r\n\r\n）
  const lfBoundary = span.lastIndexOf("\n\n", rel - 1);
  const crlfBoundary = span.lastIndexOf("\r\n\r\n", rel - 1);
  const offset = crlfBoundary > lfBoundary ? crlfBoundary + 4 : lfBoundary === -1 ? 0 : lfBoundary + 2;
  const paraLine = spanStartLine + (span.slice(0, offset).match(/\n/g)?.length ?? 0);
  return { offset, paraLine };
}

export async function handleSection(
  args: SectionArgs,
  rt: Runtime,
  anchor: PathAnchor = cwdAnchor,
): Promise<DeliveredEnvelope> {
  return withLoadedDoc(
    { args, rt, anchor, tool: "smart_read_section", maxBytes: CONFIG.outlineWindowMaxBytes },
    (ctx) => {
      const { docVersion, parsed: p } = ctx;
      // 只有完整字符串 "unverified" 跳过版本比对；大小写、首尾空白与同义词仍按版本不符拒绝
      const versionNotice = args.doc_version === UNVERIFIED_DOC_VERSION ? UNVERIFIED_VERSION_NOTICE : undefined;
      if (versionNotice === undefined && args.doc_version !== docVersion) {
        return businessFailure(
          "smart_read_section",
          `doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document); this call was rejected. Using old coordinates or continuation cursors on the current version could return mismatched content. Fetch the outline again to obtain the current doc_version, then retry`,
          [outlineHint(p.absPath)],
          { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
        );
      }
      // 候选成功响应已在 sectionEnvelopeInput 纳入 versionNotice 以便 40KB 回校计量；此处去重补齐早退失败分支
      const candidate = finalizeEnvelope(
        runVerifiedSection(args, rt, ctx, versionNotice),
        ctx.anchorNotice,
        versionNotice,
      );
      const rebuild = (): Envelope =>
        finalizeEnvelope(
          businessFailure(
            "smart_read_section",
            `Fixed response overhead exhausted the ${CONFIG.outlineWindowMaxBytes}-byte response budget; no partial content was returned. Use smart_read_outline to navigate smaller units`,
            [outlineHint(p.absPath)],
            { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
          ),
          ctx.anchorNotice,
          versionNotice,
        );
      return { envelope: candidate, rebuild };
    },
  );
}

interface PreambleRequest {
  args: SectionArgs;
  ctx: LoadedDocContext;
  versionNotice: string | undefined;
  preambleEnd: number;
}

/**
 * 文头零散行直读：行号落在首标题之前（frontmatter 与无属主行）且未提供 heading 时，
 * 直接返回该区域原文并走同一套 40KB 整响应回校与 start_from_line 落点规则；
 * 截断/续页/完整交付诊断统一由 PreambleFact 驱动。
 */
function runPreambleSection({ args, ctx, versionNotice, preambleEnd }: PreambleRequest): Envelope {
  const { docVersion, parsed: p, cacheHit, parseMs } = ctx;
  let preambleOffset = args.content_offset;
  const preambleNotices: string[] = [];
  if (args.start_from_line !== undefined) {
    if (args.content_offset !== undefined) {
      preambleNotices.push(
        `start_from_line=${args.start_from_line} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
      );
    } else if (args.start_from_line > preambleEnd) {
      return businessFailure(
        "smart_read_section",
        `start_from_line=${args.start_from_line} is outside the preamble (lines 1-${preambleEnd}). It must fall within the area being read. Move start_from_line into that range, or omit it and enter directly with section_line=<line_in_preamble>`,
        [outlineHint(p.absPath)],
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      );
    } else {
      const { offset, paraLine } = paragraphStartOffset(p.source, p.lineStarts, 1, preambleEnd, args.start_from_line);
      if (offset > 0) {
        preambleOffset = offset;
        preambleNotices.push(
          paraLine > args.start_from_line
            ? `start_from_line=${args.start_from_line} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; lines 1-${paraLine - 1} were omitted`
            : `start_from_line=${args.start_from_line} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; lines 1-${paraLine - 1} were omitted`,
        );
      }
    }
  }
  const firstRoot = p.roots[0];
  const preambleText = sliceLines(p.source, p.lineStarts, 1, preambleEnd);
  const preambleStart = preambleOffset ?? 0;
  const byteStart = Buffer.byteLength(preambleText.slice(0, preambleStart), "utf8");
  return calibrateSectionResponse(
    {
      p,
      docVersion,
      initialBudget: {
        maxBytes: CONFIG.sectionByteBudget,
        maxCodepoints: CONFIG.sectionByteBudgetMaxCodepoints,
      },
    },
    (contentBudget) => {
      const { payload, notices } = readPreamble(p.source, p.lineStarts, preambleEnd, preambleOffset, contentBudget);
      notices.unshift(...preambleNotices);
      const preambleFact: PreambleFact = {
        code: "section.preamble",
        requestedLine: args.section_line!,
        endLine: preambleEnd,
        offset: preambleStart,
        byteStart,
        deliveredBytes: payload.content_bytes,
        fullBytes: payload.direct_bytes,
        truncated: payload.truncated,
        nextOffset: payload.next_content_offset,
        atEnd: preambleOffset !== undefined && preambleOffset >= preambleText.length,
      };
      notices.push(...renderMcpDiagnostics([preambleFact]));
      const input = sectionEnvelopeInput(p, {
        docVersion,
        payload,
        hints: payload.truncated
          ? [sectionOffsetHint(p.absPath, payload.line_range, payload.next_content_offset ?? 0, docVersion)]
          : [sectionHint(p.absPath, firstRoot.lineRange, 0, docVersion), searchHint(p.absPath)],
        notices,
        versionNotice,
        anchorNotice: ctx.anchorNotice,
        truncated: payload.truncated,
        cacheHit,
        continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
        parseMs,
      });
      return { payload, input, envelope: attachDeliveryFacts(buildEnvelope(input), [preambleFact]) };
    },
  );
}

type StartLineResult =
  | { ok: true; effectiveOffset: number | undefined; notices: string[]; hints: string[] }
  | { ok: false; envelope: Envelope };

/** start_from_line 中途入场：落点在本节直接内容内折算段首偏移；落进子节递子节凭据；出界回业务失败 */
function resolveSectionStartLine(args: SectionArgs, node: IndexedNode, ctx: LoadedDocContext): StartLineResult {
  const { docVersion, parsed: p } = ctx;
  const sfl = args.start_from_line;
  if (sfl === undefined) return { ok: true, effectiveOffset: args.content_offset, notices: [], hints: [] };
  if (args.content_offset !== undefined) {
    return {
      ok: true,
      effectiveOffset: args.content_offset,
      notices: [
        `start_from_line=${sfl} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
      ],
      hints: [],
    };
  }
  if (sfl < node.lineRange[0] || sfl > node.lineRange[1]) {
    return {
      ok: false,
      envelope: businessFailure(
        "smart_read_section",
        `start_from_line=${sfl} is outside "${echoTitle(node.title)}" (lines ${node.lineRange[0]}-${node.lineRange[1]}). It must fall within this section's direct content`,
        [sectionHint(p.absPath, node.lineRange, 0, docVersion), outlineHint(p.absPath)],
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      ),
    };
  }
  if (sfl > node.meta.directEndLine) {
    // 落进子节：定位包含该行的最深子节，递出其定位凭据
    let owner = node.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
    for (;;) {
      const deeper = owner?.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
      if (!deeper) break;
      owner = deeper;
    }
    if (!owner) return { ok: true, effectiveOffset: undefined, notices: [], hints: [] };
    return {
      ok: true,
      effectiveOffset: undefined,
      notices: [
        `start_from_line=${sfl} falls in child section "${echoTitle(nodeHeading(owner))}" (lines ${owner.lineRange[0]}-${owner.lineRange[1]}), not in this section's direct content. This section was returned from its start; use the hint to read that child section directly`,
      ],
      hints: [sectionHint(p.absPath, owner.lineRange, 0, docVersion)],
    };
  }
  const { offset, paraLine } = paragraphStartOffset(
    p.source,
    p.lineStarts,
    node.lineRange[0],
    node.meta.directEndLine,
    sfl,
  );
  if (offset <= 0) return { ok: true, effectiveOffset: undefined, notices: [], hints: [] };
  return {
    ok: true,
    effectiveOffset: offset,
    notices: [
      paraLine > sfl
        ? `start_from_line=${sfl} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; the section start through line ${paraLine - 1} was omitted from the beginning of the content`
        : `start_from_line=${sfl} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; the section start through line ${paraLine - 1} was omitted from the beginning of the content`,
    ],
    hints: [],
  };
}

function runVerifiedSection(
  args: SectionArgs,
  rt: Runtime,
  ctx: LoadedDocContext,
  versionNotice: string | undefined,
): Envelope {
  const { docVersion, parsed: p, cacheHit, parseMs } = ctx;

  // 纯按行号定位且落在首标题之前时直读文头零散行；带 heading 时仍由标题定位、section_line 仅作校验
  const preambleEnd = (p.roots[0]?.lineRange[0] ?? 1) - 1;
  if (
    args.heading === undefined &&
    args.section_line !== undefined &&
    args.section_line >= 1 &&
    args.section_line <= preambleEnd
  ) {
    return runPreambleSection({ args, ctx, versionNotice, preambleEnd });
  }

  const located = locateSection(p, args, versionNotice !== undefined);
  if ("miss" in located) {
    return unresolvedFailure("smart_read_section", located.miss, {
      requested: args.heading ?? String(args.section_line ?? ""),
      docVersion,
      path: p.absPath,
      structureLevel: p.structureLevel,
      structureLevelReason: p.structureLevelReason,
    });
  }
  const { node, notices: locateNotices } = located;

  const startResolved = resolveSectionStartLine(args, node, ctx);
  if (!startResolved.ok) return startResolved.envelope;

  const depth = args.depth ?? 0;
  let lazyWordMs = 0;
  const candidateContext: SectionCandidateContext = {
    p,
    node,
    docVersion,
    depth,
    effectiveOffset: startResolved.effectiveOffset,
    startHints: startResolved.hints,
    locateNotices,
    startNotices: startResolved.notices,
    versionNotice,
    cacheHit,
    parseMs,
    anchorNotice: ctx.anchorNotice,
    tokenizer: rt.tagTokenizer,
    resolveWordDocFreq: () => {
      lazyWordMs += ensureDocWordTerms(p, rt);
      return p.search.wordDocFreq;
    },
    wordTermsMs: () => lazyWordMs,
    docCount: p.search.docs.length,
  };

  return calibrateSectionResponse(
    {
      p,
      docVersion,
      initialBudget: {
        maxBytes: depth > 0 ? CONFIG.depthByteBudget : CONFIG.sectionByteBudget,
        maxCodepoints: depth > 0 ? CONFIG.depthByteBudgetMaxCodepoints : CONFIG.sectionByteBudgetMaxCodepoints,
      },
    },
    (contentBudget) => buildSectionCandidate(contentBudget, candidateContext),
  );
}
