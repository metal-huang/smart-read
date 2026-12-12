/** smart_read_section 编排与响应组装；从 router.ts 机械抽取（src 分层批 5c）。 */

import { CONFIG } from "../config.js";
import {
  buildEnvelope,
  makeEnvelope,
  outlineHint,
  outlineFromLineHint,
  recordEnvelopeMetric,
  searchHint,
  sectionHint,
  sectionOffsetHint,
  type EnvelopeInput,
} from "../envelope.js";
import { businessFailure, finalizeEnvelope, loadDocByPath, openTarget, unresolvedFailure } from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import { type MetricsSink } from "../metrics.js";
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

/** 只说明本次未比对、使用的是当前磁盘文件。正文是否交付由 error 或 payload 表达，这里不得声称已返回文件。 */
const UNVERIFIED_VERSION_NOTICE =
  "doc_version was the explicit unverified sentinel, so this call did not compare versions and used the file now on disk. Pass this response's doc_version back verbatim next time";

/**
 * 有 paragraph_map 时附的防误读 notice（DESIGN §四）：说明 clue 是从各段原文逐字摘出的片段，
 * 按 bold/link/first-sentence/top-word 优先级取第一个，**不是摘要**，仅供定位；判断段落内容以正文为准。
 */
const PARAGRAPH_MAP_NOTICE =
  "paragraph_map lists one locator per paragraph in this section: each clue is a verbatim snippet taken from that paragraph's own text (a bold phrase, link text, first sentence, or top word, in that priority order). These clues are NOT summaries; use them only to locate a paragraph, and read the delivered body to judge what a paragraph actually says";

type Located = { node: IndexedNode; notices: string[] } | { miss: string };

function locateSection(p: ParsedDoc, args: SectionArgs, versionSkipped = false): Located {
  const notices: string[] = [];
  const nodes = Array.from(p.index.values());

  // 两个定位凭据都缺的情形在协议层已被 zod refine 拦成 -32602（server.ts section schema），
  // 2026-10-06 裁定 32 §6.4 判为死代码删除：这里的 `!` 只为类型收窄，不是可达分支。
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
  truncated: boolean;
  cacheHit: boolean;
  continueCursor?: number;
  parseMs?: number;
}

/** section 两个出口共用的纯输入构造；最终序列化回校的候选响应不得提前写遥测。 */
function sectionEnvelopeInput(p: ParsedDoc, opts: SectionEnvelopeOptions): EnvelopeInput {
  // 非 UTF-8 解码公告（DESIGN 20261116 §七）：置顶，UTF-8 无此条；与本次定位/续读 notice 并列
  const notices = p.encodingNotice ? [p.encodingNotice, ...opts.notices] : opts.notices;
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

/** section 两个出口（文头零散行 / 正常节）共用的响应包装骨架：两路的差异只在 payload/hints/notices/continueCursor */
function sectionEnvelope(p: ParsedDoc, opts: SectionEnvelopeOptions, sink: MetricsSink): Envelope {
  return makeEnvelope(sectionEnvelopeInput(p, opts), sink);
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
  /** paragraph_map 词频兜底用的词级切词器（复用 Runtime.tagTokenizer，与 tags 同一策略） */
  tokenizer: WordTokenizer;
  /** 词频过滤 ② 的文档级 df 材料（SearchIndex 已有，直接引用不算新开销） */
  wordDocFreq: ReadonlyMap<string, number>;
  docCount: number;
}

function sectionBaseHints(context: SectionCandidateContext, payload: ReadSectionPayload): string[] {
  const { p, node, docVersion, startHints } = context;
  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [
      sectionOffsetHint(p.absPath, node.lineRange, payload.next_content_offset, docVersion),
      // sfl 落进子节且本节同时被截断时，子节定位凭据不能因续读 hint 优先而指空。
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
  // 找回被省略子节的唯一导航路径不能被尾随 search 淹没；正文续读与 start_from_line 提示仍保持原优先级。
  const recovery = outlineFromLineHint(context.p.absPath, payload.children_outline_from_line, context.docVersion);
  const trailingSearch = hints.at(-1)?.startsWith("smart_read_search(") ?? false;
  hints.splice(trailingSearch ? hints.length - 1 : hints.length, 0, recovery);
  return hints;
}

function buildSectionCandidate(contentBudget: ContentBudget, context: SectionCandidateContext) {
  const { p, node, docVersion, depth, effectiveOffset, cacheHit, parseMs } = context;
  const read = readSection(node, p.index, p.source, p.lineStarts, depth, effectiveOffset, contentBudget);
  const notices = [...read.notices];
  let payload = read.payload;

  // 平铺超长节段落线索菜单（2026-11-18 DESIGN 方案乙）：仅在本节被预算截断且**无真子节**时附上。
  // 降级段落组（chunk）本身就是按段落封的组、菜单无增量信息，不发。有子节的节靠 children 导航。
  // 段落边界取文档解析期的根级段落区间，只对被采样段落各解析一次小切片；同一文档版本下按 section_id 记忆。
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
            wordDocFreq: context.wordDocFreq,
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
    truncated: payload.truncated,
    cacheHit,
    continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
    parseMs,
  });
  return {
    payload,
    input,
    envelope: finalizeEnvelope(buildEnvelope(input), context.anchorNotice, context.versionNotice),
  };
}

/**
 * start_from_line → content_offset（2026-10-04 P4 巨节中点入场）：落点行所在段落的起点在
 * 片段文本（spanStartLine 起拼）里的偏移——段首回退使切点仍是段落边界，不碰反模式 4。
 * 返回偏移与段首行号（写 notice 用）；落点行就在片段首段时偏移为 0（没有截头，调用方不加 notice）。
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
  // 段间隔兼容 CRLF（2026-10-06 P0-3 修复）：CRLF 文档的段间隔是 \r\n\r\n，只找 \n\n 永不命中
  const lfBoundary = span.lastIndexOf("\n\n", rel - 1);
  const crlfBoundary = span.lastIndexOf("\r\n\r\n", rel - 1);
  const offset = crlfBoundary > lfBoundary ? crlfBoundary + 4 : lfBoundary === -1 ? 0 : lfBoundary + 2;
  const paraLine = spanStartLine + (span.slice(0, offset).match(/\n/g)?.length ?? 0);
  return { offset, paraLine };
}

export async function handleSection(args: SectionArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  const opened = await openTarget(args, rt, anchor, "smart_read_section");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_section");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // 2026-11-13：只有完整字符串 "unverified" 跳过比对。大小写、首尾空白与 latest 仍是普通不符戳。
  // 响应仍回带真实戳，hint 不印哨兵。真实戳一致时不多发这条 notice。
  const versionNotice = args.doc_version === UNVERIFIED_DOC_VERSION ? UNVERIFIED_VERSION_NOTICE : undefined;
  // 2026-10-06 裁定 32 §7（改判裁定 30 的三分叉）：doc_version 与当前版本不符时**一律回业务失败响应**，
  // 无论带的是定位凭据还是任何游标参数。软照读机制整体删除（§7.2）——
  // 旧口径让 Agent 拿着过期目录读新文件还只收一条 notice，白烧一轮且内容可能错。
  // 不归因措辞保留："文件改了"与"戳来自别份文档"服务端分不出来，两种可能都摆给调用方。
  if (versionNotice === undefined && args.doc_version !== docVersion) {
    // 第三参数省略：不符戳不是哨兵，不得加 unverified notice。只保留 cwd 锚定说明。
    return finalizeEnvelope(
      businessFailure(
        "smart_read_section",
        `doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document); this call was rejected. Using old coordinates or continuation cursors on the current version could return mismatched content. Fetch the outline again to obtain the current doc_version, then retry`,
        [outlineHint(p.absPath)],
        rt.metricsSink,
        // 裁定 32 §3.1：当前版本已解析在手，档位照实填（不归因于失败这件事本身）
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      ),
      opened.notice,
    );
  }

  // 文头零散行读取（2026-09-27 裁定①）：行号落在首标题之前（frontmatter 信息区与无属主行）时直接返回
  // 该区域原文——它不是章节（无 id/路径/面包屑），但 search 印出的行号必须是有效定位凭据，不许吃查无响应包装。
  // 只在"纯按行号定位"时进入：带了 heading 就由标题定位，section_line 退回顾有的校验角色。
  const preambleEnd = (p.roots[0]?.lineRange[0] ?? 1) - 1;
  if (
    args.heading === undefined &&
    args.section_line !== undefined &&
    args.section_line >= 1 &&
    args.section_line <= preambleEnd
  ) {
    // start_from_line 同穿线（P4）：落点只许在文头零散行内；与 content_offset 同给时 offset 胜
    let preambleOffset = args.content_offset;
    const preambleNotices: string[] = [];
    if (args.start_from_line !== undefined) {
      if (args.content_offset !== undefined) {
        preambleNotices.push(
          `start_from_line=${args.start_from_line} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
        );
      } else if (args.start_from_line > preambleEnd) {
        return finalizeEnvelope(
          businessFailure(
            "smart_read_section",
            `start_from_line=${args.start_from_line} is outside the preamble (lines 1-${preambleEnd}). It must fall within the area being read. Move start_from_line into that range, or omit it and enter directly with section_line=<line_in_preamble>`,
            [outlineHint(p.absPath)],
            rt.metricsSink,
            // 裁定 32 §3.1 第 5 项：文档已解析在手，档位照实填
            { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
          ),
          opened.notice,
          versionNotice,
        );
      } else {
        const { offset, paraLine } = paragraphStartOffset(p.source, p.lineStarts, 1, preambleEnd, args.start_from_line);
        if (offset > 0) {
          preambleOffset = offset;
          preambleNotices.push(
            paraLine > args.start_from_line
              ? // 落点行是空行（段间隔）：段首回退到其后下一段的起点（2026-10-06 台账 P2-11 措辞）
                `start_from_line=${args.start_from_line} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; lines 1-${paraLine - 1} were omitted`
              : `start_from_line=${args.start_from_line} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; lines 1-${paraLine - 1} were omitted`,
          );
        }
      }
    }
    const { payload, notices } = readPreamble(p.source, p.lineStarts, preambleEnd, preambleOffset);
    notices.unshift(...preambleNotices);
    notices.push(
      `Line ${args.section_line} is in the preamble before the first heading (frontmatter and unowned lines), not in any section. The whole preamble (lines 1-${preambleEnd}) was returned`,
    );
    const firstRoot = p.roots[0];
    return finalizeEnvelope(
      sectionEnvelope(
        p,
        {
          docVersion,
          payload,
          hints: payload.truncated
            ? [sectionOffsetHint(p.absPath, payload.line_range, payload.next_content_offset ?? 0, docVersion)]
            : [sectionHint(p.absPath, firstRoot.lineRange, 0, docVersion), searchHint(p.absPath)],
          notices,
          truncated: payload.truncated,
          cacheHit,
          continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
          parseMs,
        },
        rt.metricsSink,
      ),
      opened.notice,
      versionNotice,
    );
  }

  const located = locateSection(p, args, versionNotice !== undefined);
  if ("miss" in located) {
    return finalizeEnvelope(
      unresolvedFailure("smart_read_section", located.miss, rt.metricsSink, {
        requested: args.heading ?? String(args.section_line ?? ""),
        docVersion,
        path: p.absPath,
        // 裁定 32 §3.1 第 1 项：查无时文档往往结构完好，档位照实填（这是冷启动误判的案发场景）
        structureLevel: p.structureLevel,
        structureLevelReason: p.structureLevelReason,
      }),
      opened.notice,
      versionNotice,
    );
  }
  const { node, notices: locateNotices } = located;

  // start_from_line 中途入场（2026-10-04 P4）：行 → 段首偏移 → 当 content_offset 传入。
  // 落点只许在本节直接内容（标题行到 directEndLine）：落进子节递子节定位凭据、落出本节走 in-band 失败响应包装
  let effectiveOffset = args.content_offset;
  const startNotices: string[] = [];
  let startHints: string[] = [];
  if (args.start_from_line !== undefined) {
    const sfl = args.start_from_line;
    if (args.content_offset !== undefined) {
      startNotices.push(
        `start_from_line=${sfl} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
      );
    } else if (sfl < node.lineRange[0] || sfl > node.lineRange[1]) {
      return finalizeEnvelope(
        businessFailure(
          "smart_read_section",
          `start_from_line=${sfl} is outside "${echoTitle(node.title)}" (lines ${node.lineRange[0]}-${node.lineRange[1]}). It must fall within this section's direct content`,
          [sectionHint(p.absPath, node.lineRange, 0, docVersion), outlineHint(p.absPath)],
          rt.metricsSink,
          // 裁定 32 §3.1 第 4 项：文档已解析在手，档位照实填
          { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
        ),
        opened.notice,
        versionNotice,
      );
    } else if (sfl > node.meta.directEndLine) {
      // 落进某个子节：递那一节的定位凭据（找包含该行的最深子节）
      let owner = node.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
      for (;;) {
        const deeper = owner?.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
        if (!deeper) break;
        owner = deeper;
      }
      if (owner) {
        startNotices.push(
          `start_from_line=${sfl} falls in child section "${echoTitle(nodeHeading(owner))}" (lines ${owner.lineRange[0]}-${owner.lineRange[1]}), not in this section's direct content. This section was returned from its start; use the hint to read that child section directly`,
        );
        startHints = [sectionHint(p.absPath, owner.lineRange, 0, docVersion)];
      }
    } else {
      const { offset, paraLine } = paragraphStartOffset(
        p.source,
        p.lineStarts,
        node.lineRange[0],
        node.meta.directEndLine,
        sfl,
      );
      if (offset > 0) {
        effectiveOffset = offset;
        startNotices.push(
          paraLine > sfl
            ? // 落点行是空行（段间隔）：段首回退到其后下一段的起点，行号账不变（2026-10-06 台账 P2-11 措辞）
              `start_from_line=${sfl} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; the section start through line ${paraLine - 1} was omitted from the beginning of the content`
            : `start_from_line=${sfl} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; the section start through line ${paraLine - 1} was omitted from the beginning of the content`,
        );
      }
    }
  }

  const depth = args.depth ?? 0;
  const candidateContext: SectionCandidateContext = {
    p,
    node,
    docVersion,
    depth,
    effectiveOffset,
    startHints,
    locateNotices,
    startNotices,
    versionNotice,
    cacheHit,
    parseMs,
    anchorNotice: opened.notice,
    tokenizer: rt.tagTokenizer,
    wordDocFreq: p.search.wordDocFreq,
    docCount: p.search.docs.length,
  };

  // 原始 UTF-8 预算不包含 JSON 转义与响应包装。只有最终序列化超 40KB 闸时才收紧正文并重建整份 payload；
  // children 前缀不再裁，避免与 outline 的共享截短判定分叉。候选一律纯构造，最终响应只记一次遥测。
  // 2026-11-17：正文预算改双闸。整响应闸是字节口径，故回校只收紧字节上限，码元上限保持配置值不动——
  // 字节收紧只会更早触顶，码元闸始终是上界，不影响收敛。
  const contentCpCap = depth > 0 ? CONFIG.depthByteBudgetMaxCodepoints : CONFIG.sectionByteBudgetMaxCodepoints;
  let contentBudget: number = depth > 0 ? CONFIG.depthByteBudget : CONFIG.sectionByteBudget;
  const buildCandidate = (): ReturnType<typeof buildSectionCandidate> =>
    buildSectionCandidate({ maxBytes: contentBudget, maxCodepoints: contentCpCap }, candidateContext);
  let candidate = buildCandidate();
  const responseBytes = (): number => Buffer.byteLength(JSON.stringify(candidate.envelope), "utf8");
  for (let round = 0; round < 8 && responseBytes() > CONFIG.outlineWindowMaxBytes; round++) {
    if (candidate.payload.content_bytes <= 1 || contentBudget <= 1) break;
    const serializedContent = Buffer.byteLength(JSON.stringify(candidate.payload.content), "utf8");
    const excess = responseBytes() - CONFIG.outlineWindowMaxBytes;
    const allowedSerialized = Math.max(1, serializedContent - excess);
    const scaled = Math.max(1, Math.floor(candidate.payload.content_bytes * (allowedSerialized / serializedContent)));
    const nextBudget = Math.max(1, Math.min(contentBudget - 1, candidate.payload.content_bytes - 1, scaled));
    contentBudget = nextBudget;
    candidate = buildCandidate();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes && contentBudget > 1) {
    contentBudget = 1;
    candidate = buildCandidate();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes) {
    // 固定包装自身已耗尽其余额度时不能静默越闸，也不能丢正文后给不前进的游标；退回可诊断的业务失败。
    return finalizeEnvelope(
      businessFailure(
        "smart_read_section",
        `Fixed response overhead exhausted the ${CONFIG.outlineWindowMaxBytes}-byte response budget; no partial content was returned. Use smart_read_outline to navigate smaller units`,
        [outlineHint(p.absPath)],
        rt.metricsSink,
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      ),
      opened.notice,
      versionNotice,
    );
  }
  recordEnvelopeMetric(candidate.input, candidate.envelope, rt.metricsSink);
  return candidate.envelope;
}
