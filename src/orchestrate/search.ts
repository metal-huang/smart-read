/** smart_read_search 编排与响应组装；从 router.ts 机械抽取（src 分层批 5c）。 */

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
import { businessFailure, finalizeEnvelope, loadDocByPath, openTarget } from "./docLoad.js";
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
 * depth=0 单跳是否装不下某节的直接内容（2026-11-17 双闸）：字节或码元任一超预算即会截断，需提示 sfl 中点入场。
 * 先看已缓存的 directBytes（够大直接判）；字节未超再按码点数复核——此时直接内容 ≤ 字节闸，
 * 切片与码点计数成本有界（仅对首个命中的属主节各一次）。
 */
function directContentExceedsOneCallBudget(p: ParsedDoc, node: IndexedNode): boolean {
  if (node.meta.directBytes > CONFIG.sectionByteBudget) return true;
  const text = sliceLines(p.source, p.lineStarts, node.lineRange[0], node.meta.directEndLine);
  return Array.from(text).length > CONFIG.sectionByteBudgetMaxCodepoints;
}

// eslint-disable-next-line complexity -- 句柄本身是校验+装载+分派的长编排，查询语法校验只多加一个早退分支
export async function handleSearch(args: SearchArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  // DESIGN 20261118：先解析查询语法（纯字符串、无需文档）。MCP 侧 server 的 zod refine 已把非法语法
  // 转成 -32602；这里再判一次是给 CLI 直接调用 handleSearch 的兜底——非法语法回 in-band 失败，不崩。
  const parsedSyntax = parseQuerySyntax(args.query);
  if (!parsedSyntax.ok) {
    return businessFailure("smart_read_search", parsedSyntax.error, [], rt.metricsSink);
  }
  const regexMode = parsedSyntax.spec.mode === "regex";
  // 语法 term 模式（含 -/+/field: 等 sigil）：走 runTermSearch，本身就不跑 fuzzy 兜底。
  const syntaxTermMode = parsedSyntax.spec.mode === "terms" && parsedSyntax.spec.usedSyntax;
  const rank = args.rank ?? "bm25";
  const opened = await openTarget(args, rt, anchor, "smart_read_search");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_search");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // terms 取本层实际命中的词集（主层=切词，兜底层=扩展词）：命中行长行窗口聚焦的定位词源。
  // 语法模式 / 正则模式由 runSearch 内部按解析结果分派（默认无语法时逐字节等同现状）。
  const { hits, terms } = runSearch(p.search, args.query, args.case_sensitive === true, rank);
  // 裁定 1：固定上限不翻页——limit 只能把闸往下调，超出按 searchMaxHits 计
  const maxHits = Math.min(args.limit ?? CONFIG.searchMaxHits, CONFIG.searchMaxHits);
  // context 同款钳制（2026-09-26 审查返修）：无上限时巨型 context 会把交付单元撑过 40 KB 整响应闸
  const context = Math.min(args.context ?? 0, CONFIG.searchMaxContext);
  const format = (maxBytes: number): FormattedHits =>
    formatHits(hits, p.search, {
      maxHits,
      maxBytes,
      context,
      lineChars: CONFIG.searchHitLineChars,
      terms,
      // 词边界用可插拔分词器定界（与 tags 同一策略实例）：多片段省略切点不切词
      wordStarts: (text) => wordStarts(rt.tagTokenizer, text),
      // 区域标签归属（DESIGN 20261116）：ParsedDoc 内部字段透传，只为无章节归属的命中印 [frontmatter]/[preamble]
      frontmatterRange: p.frontmatterRange,
    });

  const build = (formatted: FormattedHits): { input: EnvelopeInput; envelope: Envelope } => {
    const empty = formatted.totalHits === 0;
    const payload = {
      query: args.query,
      // total_hits 是全文档真实命中数（裁定 1），不受双闸影响；闸只切交付，不切事实
      total_hits: formatted.totalHits,
      shown_hits: formatted.shownHits,
      truncated: formatted.truncated,
      results: formatted.text,
      // context 裁减信号（2026-10-06 台账 P2-9，产品主人拍板双通道之一：机器可读字段；
      // 另一通道是下方 notices 的人话）。字段恒定回带（口径一致、不玩"有时缺席"）。
      // requested=钳制后的请求值（每条前后各 N 行），lines=实际印出的上下文行数，trimmed=有行因预算被裁
      context_delivered: formatted.context,
    };
    const hints: string[] = [];
    if (empty) {
      hints.push(outlineHint(p.absPath));
    } else {
      // hint 恒指首个命中：文头零散行命中同样可下钻（2026-09-27 裁定①——section 直接返回该区域原文）。
      // 巨节条件发射（2026-10-04 P4）：属主节超一跳预算时 hint 直接带 start_from_line 中点入场，
      // 否则修复永不触发（小节照旧整节给）。判定用**直接内容**口径（2026-10-06 台账 P1-1）：
      // depth=0 一跳只交付直接内容，子树口径会让「短引言+巨子树」节过发射——跟 hint 走 sfl
      // 反而截头丢标题行，普通 section(line=N) 本可整节给全
      const owner = p.search.anchorable.get(hits[0].docId);
      hints.push(
        owner !== undefined && directContentExceedsOneCallBudget(p, owner)
          ? sectionStartHint(p.absPath, hits[0].line, docVersion)
          : sectionLineHint(p.absPath, hits[0].line, docVersion),
      );
      if (formatted.truncated) hints.push(searchHint(p.absPath));
    }
    const notices: string[] = [];
    // 非 UTF-8 解码公告（DESIGN 20261116 §七）：UTF-8 无此条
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
      // 措辞不许说谎（裁定 24 同款）：零词查询根本没进检索层；2026-09-27 裁定②起 CJK 词
      // 不进 fuzzy——查询里一个可扩展的词都没有时，不能声称"拼写变体兜底已试过"。
      // 2026-11-16 case_sensitive=true 时 fuzzy 兜底层被整体关闭，同样不能声称试过拼写变体。
      // 2026-11-18 正则模式零命中：不是词集/拼写问题，直接报"没有行匹配该 pattern"。
      // 2026-11-18 深审 P2-1：语法 term 模式（-/+/field:）零命中也不能说"拼写变体已试过"——
      // 该模式根本不跑 fuzzy。按 regexMode 同款分叉给如实措辞。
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
      // 2026-10-09 盲测战利品（台账「search 的 refine 建议 notice 触发条件不透明」）：原英文
      // "Refine query…" 在 26 命中/limit=5 时照样印，把「显示条数被截断」说成「该收紧查询」，
      // 提示与事实打架。改为先报命中总数事实，再按闸型给对症指引（2026-10-10 对抗审查黄项：
      // 字节闸场景「调高 limit」无效——shown < maxHits 即字节闸先停，条数闸场景 shown==maxHits）。
      notices.push(
        formatted.shownHits >= maxHits
          ? args.limit !== undefined && args.limit < CONFIG.searchMaxHits
            ? `Found ${formatted.totalHits} hits; limit=${args.limit} returned only the first ${formatted.shownHits}. Raise limit (maximum ${CONFIG.searchMaxHits}) to see more, or narrow the query`
            : `Found ${formatted.totalHits} hits; only the first ${formatted.shownHits} were returned. limit is already at its maximum (${CONFIG.searchMaxHits}); narrow the query`
          : `Found ${formatted.totalHits} hits; the 40 KB whole-response budget fit only the first ${formatted.shownHits}. Narrow the query, or read the owning sections with smart_read_section`,
      );
    }
    // P2-9 双通道之二：人话说明裁减为什么发生（整次响应 40 KB 主闸），并指路 section 精读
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
      parseMs,
      // 遥测维度（2026-10-06 §三-8）：命中条数与 limit/context 的**生效值**（钳制后）复用 presentation
      // 字段印出；查询词原文永不记（裁定 13"永不记文档内容"——查询词常是正文里抄出的一句），只记码位数
      presentation: `hits=${formatted.shownHits}/${formatted.totalHits} limit=${maxHits} context=${context} qchars=${Array.from(args.query).length}`,
    };
    return { input, envelope: buildEnvelope(input) };
  };

  // 与大纲同一迭代回校（裁定 22 的口径在 search 复用，裁定 2 紧凑配套②）：主闸量整次响应字节，
  // 撞闸时把响应包装其余开销从闸里预扣、按新预算重排。2026-09-26 审查返修：截断态翻转会多长
  // hint/notice（约 110 B），"第二次只会更少不会更多"被证伪——改为每轮按当前响应包装实算 reserve
  // 迭代收敛（形状最多变一次，三轮内收敛）；遥测只对最终交付的响应包装记一次。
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
  // 终局兜底（与 handleOutline 同款，2026-10-05 本地工程台账『§三』）：两轮后仍越闸就退化为只给统计不给
  // 命中文本——「首条无条件交付」（hitFormat）在预算 ≤0 时会合法越闸，出口必须有后置断言
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > CONFIG.searchResponseMaxBytes) {
    // 命中文本整体从略 ⇒ 上下文实际交付 0 行，context 字段不能照抄撒谎（P2-9）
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
  return finalizeEnvelope(built.envelope, opened.notice);
}
