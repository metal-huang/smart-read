/** smart_read_search 编排与响应组装。 */

import { CONFIG } from "../config.js";
import { attachDeliveryFacts, renderMcpDiagnostics, type DeliveryFact } from "../deliveryDiagnostics.js";
import {
  buildEnvelope,
  finalizeDelivered,
  outlineHint,
  searchHint,
  sectionLineHint,
  sectionStartHint,
  type DeliveredEnvelope,
  type EnvelopeInput,
} from "../envelope.js";
import {
  businessFailure,
  ensureDocSearchTerms,
  withLoadedDoc,
  type LoadedDocContext,
  type ToolRunResult,
} from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import { cpExceeds, cpLength } from "../util/text/codePoints.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { runSearch } from "../search/searchIndex.js";
import { parseQuerySyntax } from "../search/querySyntax.js";
import { fuzzyExpandable } from "../search/bm25.js";
import { formatHits, type FormattedHits } from "../search/hitFormat.js";
import { wordStarts } from "../util/text/wordTokenizer.js";
import { tokenize } from "../search/tokenizer.js";
import { type Envelope, type IndexedNode, type ParsedDoc, type SearchArgs } from "../types.js";

/** depth=0 单跳是否装不下某节的直接内容：字节或码点任一超预算即会截断，需提示 start_from_line 中点入场。 */
function directContentExceedsOneCallBudget(p: ParsedDoc, node: IndexedNode): boolean {
  if (node.meta.directBytes > CONFIG.sectionByteBudget) return true;
  const text = sliceLines(p.source, p.lineStarts, node.lineRange[0], node.meta.directEndLine);
  return cpExceeds(text, CONFIG.sectionByteBudgetMaxCodepoints);
}

/** 截断/裁剪的真实原因只记一次（交付事实）；MCP 与 CLI 从同一组事实各自渲染。 */
function buildSearchDiagnostics(formatted: FormattedHits, maxHits: number, fixedOverhead = false): DeliveryFact[] {
  if (fixedOverhead) return [{ code: "search.fixedOverhead", totalHits: formatted.totalHits }];
  const diagnostics: DeliveryFact[] = [];
  const budgetKb = Math.round(CONFIG.searchResponseMaxBytes / 1024);
  if (formatted.totalHits > 0 && formatted.truncated) {
    diagnostics.push(
      formatted.shownHits >= maxHits
        ? {
            code: "search.truncated.limit",
            totalHits: formatted.totalHits,
            shownHits: formatted.shownHits,
            limit: maxHits,
            maxLimit: CONFIG.searchMaxHits,
          }
        : {
            code: "search.truncated.bytes",
            totalHits: formatted.totalHits,
            shownHits: formatted.shownHits,
            budgetKb,
          },
    );
  }
  if (formatted.context.trimmed) {
    diagnostics.push({
      code: "search.context.trimmed",
      requested: formatted.context.requested,
      delivered: formatted.context.lines,
      budgetKb,
    });
  }
  return diagnostics;
}

export async function handleSearch(
  args: SearchArgs,
  rt: Runtime,
  anchor: PathAnchor = cwdAnchor,
): Promise<DeliveredEnvelope> {
  const parsedSyntax = parseQuerySyntax(args.query);
  if (!parsedSyntax.ok) {
    return finalizeDelivered(businessFailure("smart_read_search", parsedSyntax.error, []), {
      maxBytes: CONFIG.searchResponseMaxBytes,
      sink: rt.metricsSink,
    });
  }
  return withLoadedDoc(
    { args, rt, anchor, tool: "smart_read_search", maxBytes: CONFIG.searchResponseMaxBytes },
    (ctx) => runSearchInDoc(args, rt, ctx, parsedSyntax.spec),
  );
}

function runSearchInDoc(
  args: SearchArgs,
  rt: Runtime,
  ctx: LoadedDocContext,
  spec: Extract<ReturnType<typeof parseQuerySyntax>, { ok: true }>["spec"],
): ToolRunResult {
  const regexMode = spec.mode === "regex";
  const syntaxTermMode = spec.mode === "terms" && spec.usedSyntax;
  const rank = args.rank ?? "bm25";
  const { docVersion, parsed: p, cacheHit, parseMs } = ctx;
  const addedMs = regexMode ? 0 : ensureDocSearchTerms(p, rt);
  const totalParseMs = Math.round((parseMs + addedMs) * 100) / 100;

  const { hits, terms } = runSearch(p.search, args.query, args.case_sensitive === true, rank);
  const maxHits = Math.min(args.limit ?? CONFIG.searchDefaultLimit, CONFIG.searchMaxHits);
  const context = Math.min(args.context ?? 0, CONFIG.searchMaxContext);
  const format = (maxBytes: number): FormattedHits =>
    formatHits(hits, p.search, {
      maxHits,
      maxBytes,
      context,
      lineChars: CONFIG.searchHitLineChars,
      terms,
      wordStarts: (text) => wordStarts(rt.tagTokenizer, text),
      frontmatterRange: p.frontmatterRange,
    });

  const baseNotices = [p.encodingNotice, ctx.anchorNotice].filter((n): n is string => Boolean(n));

  const build = (formatted: FormattedHits, fixedOverhead = false): { input: EnvelopeInput; envelope: Envelope } => {
    const empty = formatted.totalHits === 0;
    const payload = {
      query: args.query,
      total_hits: formatted.totalHits,
      shown_hits: formatted.shownHits,
      truncated: formatted.truncated,
      results: formatted.text,
      context_delivered: formatted.context,
    };
    const hints: string[] = [];
    if (empty) {
      hints.push(outlineHint(p.absPath));
    } else {
      const owner = p.search.anchorable.get(hits[0].docId);
      hints.push(
        owner !== undefined && directContentExceedsOneCallBudget(p, owner)
          ? sectionStartHint(p.absPath, hits[0].line, docVersion)
          : sectionLineHint(p.absPath, hits[0].line, docVersion),
      );
      if (formatted.truncated) hints.push(searchHint(p.absPath));
    }
    const notices: string[] = [...baseNotices];
    const delivered = hits.slice(0, formatted.shownHits);
    if (delivered.some((hit) => hit.method === "partial" || hit.method === "fuzzy")) {
      notices.push(
        "Search method: exact means the line contains every query term and supports exact existence checks; partial means only some terms matched; fuzzy means an English spelling variant matched (CJK terms do not receive fuzzy expansion)",
      );
    }
    if (regexMode && formatted.shownHits > 0) {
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
        return anchor !== undefined && cpExceeds(anchor.title, CONFIG.outlineLineMaxChars);
      })
    ) {
      notices.push(
        `At least one search section anchor title was truncated to ${CONFIG.outlineLineMaxChars} code points with a visible suffix; the truncated title remains valid when copied back as heading`,
      );
    }
    if (empty) {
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
    }
    const diagnostics = buildSearchDiagnostics(formatted, maxHits, fixedOverhead);
    notices.push(...renderMcpDiagnostics(diagnostics));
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
      presentation: `hits=${formatted.shownHits}/${formatted.totalHits} limit=${maxHits} context=${context} qchars=${cpLength(args.query)}`,
    };
    return { input, envelope: attachDeliveryFacts(buildEnvelope(input), diagnostics) };
  };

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
  const fallback = (): Envelope =>
    build(
      {
        ...formatted,
        text: "",
        shownHits: 0,
        truncated: formatted.totalHits > 0,
        context: { ...formatted.context, lines: 0, trimmed: formatted.context.requested > 0 },
      },
      true,
    ).envelope;
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > CONFIG.searchResponseMaxBytes) {
    return { envelope: fallback(), rebuild: fallback };
  }
  return { envelope: built.envelope, rebuild: fallback };
}
