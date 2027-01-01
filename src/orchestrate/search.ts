/** smart_read_search 编排与响应组装。 */

import { CONFIG } from "../config.js";
import {
  buildEnvelope,
  outlineHint,
  recordEnvelopeMetric,
  searchHint,
  sectionLineHint,
  sectionStartHint,
  type EnvelopeInput,
} from "../envelope.js";
import { businessFailure, ensureDocSearchTerms, withLoadedDoc, type LoadedDocContext } from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { runSearch } from "../search/searchIndex.js";
import { parseQuerySyntax } from "../search/querySyntax.js";
import { fuzzyExpandable } from "../search/bm25.js";
import { formatHits, type FormattedHits } from "../search/hitFormat.js";
import { wordStarts } from "../util/text/wordTokenizer.js";
import { tokenize } from "../search/tokenizer.js";
import { type Envelope, type IndexedNode, type ParsedDoc, type SearchArgs } from "../types.js";

/**
 * depth=0 单跳是否装不下某节的直接内容：字节或码点任一超预算即会截断，需提示 start_from_line 中点入场。
 * 先看已缓存的 directBytes（超预算直接返回）；字节未超再按码点数复核，切片与计数成本有界。
 */
function directContentExceedsOneCallBudget(p: ParsedDoc, node: IndexedNode): boolean {
  if (node.meta.directBytes > CONFIG.sectionByteBudget) return true;
  const text = sliceLines(p.source, p.lineStarts, node.lineRange[0], node.meta.directEndLine);
  return Array.from(text).length > CONFIG.sectionByteBudgetMaxCodepoints;
}

export async function handleSearch(args: SearchArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  // 先解析查询语法（纯字符串、无需文档）。MCP 侧 zod 校验已将非法语法转为 -32602；
  // 这里再校验一次供 CLI 直接调用兜底，返回 in-band 失败。
  const parsedSyntax = parseQuerySyntax(args.query);
  if (!parsedSyntax.ok) {
    return businessFailure("smart_read_search", parsedSyntax.error, [], rt.metricsSink);
  }
  return withLoadedDoc({ args, rt, anchor, tool: "smart_read_search" }, (ctx) =>
    runSearchInDoc(args, rt, ctx, parsedSyntax.spec),
  );
}

function runSearchInDoc(
  args: SearchArgs,
  rt: Runtime,
  ctx: LoadedDocContext,
  spec: Extract<ReturnType<typeof parseQuerySyntax>, { ok: true }>["spec"],
): Envelope {
  const regexMode = spec.mode === "regex";
  // 语法 term 模式（含 -/+/field: 等 sigil）走 runTermSearch，不执行 fuzzy 兜底
  const syntaxTermMode = spec.mode === "terms" && spec.usedSyntax;
  const rank = args.rank ?? "bm25";
  const { docVersion, parsed: p, cacheHit, parseMs } = ctx;
  const addedMs = regexMode ? 0 : ensureDocSearchTerms(p, rt);
  const totalParseMs = Math.round((parseMs + addedMs) * 100) / 100;

  // terms 取本层实际命中的词集（主层=切词，兜底层=扩展词），供长行窗口聚焦定位使用
  const { hits, terms } = runSearch(p.search, args.query, args.case_sensitive === true, rank);
  // 未传 limit 时默认返回 searchDefaultLimit(20)，显式传参最高钳制至 searchMaxHits(100)
  const maxHits = Math.min(args.limit ?? CONFIG.searchDefaultLimit, CONFIG.searchMaxHits);
  // context 上限钳制，防止过大上下文撑穿 40 KB 整响应预算
  const context = Math.min(args.context ?? 0, CONFIG.searchMaxContext);
  const format = (maxBytes: number): FormattedHits =>
    formatHits(hits, p.search, {
      maxHits,
      maxBytes,
      context,
      lineChars: CONFIG.searchHitLineChars,
      terms,
      // 词边界使用与 tags 一致的外部可插拔分词器，避免多片段省略切在词中间
      wordStarts: (text) => wordStarts(rt.tagTokenizer, text),
      // 透传 frontmatter 区间，为无章节归属的命中标注 [frontmatter]/[preamble]
      frontmatterRange: p.frontmatterRange,
    });

  const build = (formatted: FormattedHits): { input: EnvelopeInput; envelope: Envelope } => {
    const empty = formatted.totalHits === 0;
    const payload = {
      query: args.query,
      // total_hits 是全文档真实命中数，不受条数/字节预算影响；预算只限制交付
      total_hits: formatted.totalHits,
      shown_hits: formatted.shownHits,
      truncated: formatted.truncated,
      results: formatted.text,
      // 上下文交付状态（恒定回带）：requested 为钳制后的请求行数，lines 为实际印出行数，trimmed 表示因预算被裁减
      context_delivered: formatted.context,
    };
    const hints: string[] = [];
    if (empty) {
      hints.push(outlineHint(p.absPath));
    } else {
      // hint 恒指首个命中（含文头零散行，section 可直读该区域原文）。
      // 属主节直接内容超单跳预算时带 start_from_line 中点入场；按直接内容而非子树口径判断，
      // 避免“短引言 + 大子树”被误判而截掉节首标题行。
      const owner = p.search.anchorable.get(hits[0].docId);
      hints.push(
        owner !== undefined && directContentExceedsOneCallBudget(p, owner)
          ? sectionStartHint(p.absPath, hits[0].line, docVersion)
          : sectionLineHint(p.absPath, hits[0].line, docVersion),
      );
      if (formatted.truncated) hints.push(searchHint(p.absPath));
    }
    const notices: string[] = [];
    // 非 UTF-8 解码提示（UTF-8 无此条）
    if (p.encodingNotice) notices.push(p.encodingNotice);
    const delivered = hits.slice(0, formatted.shownHits);
    if (delivered.some((hit) => hit.method === "partial" || hit.method === "fuzzy")) {
      notices.push(
        "Search method: exact means the line contains every query term and supports exact existence checks; partial means only some terms matched; fuzzy means an English spelling variant matched (CJK terms do not receive fuzzy expansion)",
      );
    }
    if (regexMode && !empty) {
      notices.push(
        "Regex mode: each hit line matched the pattern (method shows `regex`); the pattern is tested against each line separately and never spans lines",
      );
    }
    if (formatted.text.includes("…")) {
      notices.push(
        "Search line presentation: an ellipsis marks omitted text; ...[+N matches]... means N additional matches were omitted from that gap. Use smart_read_section to read the complete source lines",
      );
    }
    if (
      delivered.some((hit) => {
        const anchor = p.search.anchorable.get(hit.docId);
        return anchor !== undefined && Array.from(anchor.title).length > CONFIG.outlineLineMaxChars;
      })
    ) {
      notices.push(
        `At least one search section anchor title was truncated to ${CONFIG.outlineLineMaxChars} code points with a visible suffix; the truncated title remains valid when copied back as heading`,
      );
    }
    if (empty) {
      // 零命中提示按实际执行的路径如实说明：正则、语法 term、纯标点零词、区分大小写以及不含可扩展英文词的查询均未走拼写变体兜底
      const qTokens = tokenize(args.query);
      notices.push(
        regexMode
          ? "No hits: the regular expression matched no line in this document; check the pattern and flags, or browse sections through the outline"
          : syntaxTermMode
            ? "No hits: this query uses search syntax (-/+/field:), which does not run the English spelling-variant fuzzy fallback; try broader or shorter terms, or browse sections through the outline"
            : qTokens.length === 0
              ? "The query contains no searchable terms (only punctuation or whitespace): try keywords instead"
              : args.case_sensitive === true
                ? "No hits: the query is case-sensitive and the English spelling-variant fallback is disabled in this mode; try broader or shorter keywords with matching case, or browse sections through the outline"
                : qTokens.some((t) => fuzzyExpandable(t))
                  ? "No hits: try broader or shorter keywords (English spelling variants were already tried), or browse sections through the outline"
                  : "No hits: try broader or shorter keywords, or browse sections through the outline",
      );
    } else if (formatted.truncated) {
      // 截断提示先报真实命中总数，再按先触发的闸型给指引：shown >= maxHits 为条数上限，shown < maxHits 为 40 KB 整响应预算
      notices.push(
        formatted.shownHits >= maxHits
          ? maxHits < CONFIG.searchMaxHits
            ? `Found ${formatted.totalHits} hits; limit=${maxHits} returned only the first ${formatted.shownHits}. Raise limit (maximum ${CONFIG.searchMaxHits}) to see more, or narrow the query`
            : `Found ${formatted.totalHits} hits; only the first ${formatted.shownHits} were returned. limit is already at its maximum (${CONFIG.searchMaxHits}); narrow the query`
          : `Found ${formatted.totalHits} hits; the 40 KB whole-response budget fit only the first ${formatted.shownHits}. Narrow the query, or read the owning sections with smart_read_section`,
      );
    }
    // 当上下文因 40 KB 整响应预算被裁减时，附人类可读说明并指引改用 smart_read_section
    if (formatted.context.trimmed) {
      notices.push(
        `Context lines requested with context=${formatted.context.requested} were trimmed by the 40 KB whole-response budget (${formatted.context.lines} context lines delivered; hit lines and anchors are preserved). Use smart_read_section for the complete surrounding context`,
      );
    }
    const input: EnvelopeInput = {
      tool: "smart_read_search",
      docVersion,
      structureLevel: p.structureLevel,
      structureLevelReason: p.structureLevelReason,
      payload,
      nextActionsHint: hints,
      notices: notices.length > 0 ? notices : undefined,
      truncated: formatted.truncated,
      cacheHit,
      path: p.absPath,
      sizeBytes: p.sizeBytes,
      parseMs: totalParseMs,
      // 遥测复用 presentation 记录命中条数、生效 limit/context 与查询码位数；不记录查询原文，避免泄露文档内容
      presentation: `hits=${formatted.shownHits}/${formatted.totalHits} limit=${maxHits} context=${context} qchars=${Array.from(args.query).length}`,
    };
    return { input, envelope: buildEnvelope(input) };
  };

  // 整次响应字节预算回校：撞闸时按当前响应包装实算固定开销 reserve 并重排
  // （截断态翻转会新增 hint/notice，每轮实算可在两轮内收敛）；遥测只记录最终交付的响应包装。
  let budget = CONFIG.searchResponseMaxBytes;
  let formatted = format(budget);
  let built = build(formatted);
  for (let round = 0; round < 2; round++) {
    const bytes = Buffer.byteLength(JSON.stringify(built.envelope), "utf8");
    if (bytes <= CONFIG.searchResponseMaxBytes) break;
    const reserve = bytes - Buffer.byteLength(formatted.text, "utf8");
    budget = CONFIG.searchResponseMaxBytes - reserve;
    formatted = format(budget);
    built = build(formatted);
  }
  // 终局兜底：两轮回校后仍越闸（如预算 ≤0 时首条无条件交付导致超限），退化为只给统计不给命中文本
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > CONFIG.searchResponseMaxBytes) {
    // 命中文本整体省略，同步清零实际交付的上下文行数
    built = build({
      ...formatted,
      text: "",
      shownHits: 0,
      context: { ...formatted.context, lines: 0, trimmed: formatted.context.requested > 0 },
    });
    built.envelope.notices = [
      ...(built.envelope.notices ?? []),
      "Fixed response overhead exhausted the budget: only hit statistics are returned; result text omitted — narrow the query or reduce context and retry",
    ];
  }
  recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
  return built.envelope;
}
