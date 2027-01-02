/**
 * 交付诊断的结构化事实源（B1-2）。
 *
 * 生产方只构造事实并挂到最终响应包装（WeakMap，不进 wire、不持久化）；MCP notices 与 CLI stderr
 * 分别从同一事实渲染，不再由 CLI 猜英文子串或自己重写一套可能矛盾的截断建议。
 */
import type { Envelope } from "./types.js";

interface SearchTruncatedLimitFact {
  code: "search.truncated.limit";
  totalHits: number;
  shownHits: number;
  limit: number;
  maxLimit: number;
}

interface SearchTruncatedBytesFact {
  code: "search.truncated.bytes";
  totalHits: number;
  shownHits: number;
  budgetKb: number;
}

interface SearchContextTrimmedFact {
  code: "search.context.trimmed";
  requested: number;
  delivered: number;
  budgetKb: number;
}

interface SearchFixedOverheadFact {
  code: "search.fixedOverhead";
  totalHits: number;
}

export interface PreambleFact {
  code: "section.preamble";
  requestedLine: number;
  endLine: number;
  offset: number;
  /** 本页正文在文头 UTF-8 字节串中的起点；与 UTF-16 的 content_offset 不是同一把尺 */
  byteStart: number;
  deliveredBytes: number;
  fullBytes: number;
  truncated: boolean;
  nextOffset: number | null;
  atEnd: boolean;
}

interface FrontmatterFieldsTruncatedFact {
  code: "outline.frontmatterFieldsTruncated";
  truncatedFields: number;
  omittedChars: number;
  omittedKeyFields: number;
  omittedBudgetFields: number;
  valueLimit: number;
  keyLimit: number;
  bytesLimit: number;
  rawReturned: boolean;
  rawOmittedChars: number;
  rawOmittedByBudget?: boolean;
}

export type DeliveryFact =
  | SearchTruncatedLimitFact
  | SearchTruncatedBytesFact
  | SearchContextTrimmedFact
  | SearchFixedOverheadFact
  | PreambleFact
  | FrontmatterFieldsTruncatedFact;

const factsByEnvelope = new WeakMap<Envelope, readonly DeliveryFact[]>();

/** 给候选挂事实（合并已有项）；只影响进程内诊断，不参与 JSON 序列化。 */
export function attachDeliveryFacts(envelope: Envelope, facts: readonly DeliveryFact[]): Envelope {
  if (facts.length === 0) return envelope;
  const existing = factsByEnvelope.get(envelope) ?? [];
  factsByEnvelope.set(envelope, [...existing, ...facts]);
  return envelope;
}

export function deliveryFactsOf(envelope: Envelope): readonly DeliveryFact[] {
  return factsByEnvelope.get(envelope) ?? [];
}

/** 响应包装因追加 notice / 重建而被 spread 时，把生产方的事实一并带到新对象。 */
export function inheritDeliveryFacts(from: Envelope, to: Envelope): void {
  const facts = factsByEnvelope.get(from);
  if (facts !== undefined && from !== to) factsByEnvelope.set(to, facts);
}

function renderSearchMcp(fact: SearchTruncatedLimitFact | SearchTruncatedBytesFact): string {
  if (fact.code === "search.truncated.bytes") {
    return `Found ${fact.totalHits} hits; the ${fact.budgetKb} KB whole-response budget fit only the first ${fact.shownHits}. Narrow the query, or read the owning sections with smart_read_section`;
  }
  return fact.limit < fact.maxLimit
    ? `Found ${fact.totalHits} hits; limit=${fact.limit} returned only the first ${fact.shownHits}. Raise limit (maximum ${fact.maxLimit}) to see more, or narrow the query`
    : `Found ${fact.totalHits} hits; only the first ${fact.shownHits} were returned. limit is already at its maximum (${fact.maxLimit}); narrow the query`;
}

function renderPreambleMcp(fact: PreambleFact): string {
  const head = `Line ${fact.requestedLine} is in the preamble before the first heading (frontmatter and unowned lines), not in any section.`;
  if (fact.atEnd) {
    return `${head} content_offset=${fact.offset} is at or past the end of the preamble (lines 1-${fact.endLine}); no preamble text was returned.`;
  }
  if (fact.truncated) {
    const lastByte = fact.byteStart + Math.max(fact.deliveredBytes - 1, 0);
    const lead =
      fact.offset === 0 ? "Only the first part of the preamble was returned" : "Only part of the preamble was returned";
    return `${head} ${lead}: bytes ${fact.byteStart}-${lastByte} of ${fact.fullBytes} (lines 1-${fact.endLine}). Continue at content_offset=${fact.nextOffset}.`;
  }
  if (fact.offset > 0) {
    return `${head} The preamble spans lines 1-${fact.endLine}; this response returned its remaining suffix from content_offset=${fact.offset}.`;
  }
  return `${head} The whole preamble (lines 1-${fact.endLine}) was returned`;
}

function describeFrontmatterOmission(fact: FrontmatterFieldsTruncatedFact): string {
  const parts: string[] = [];
  if (fact.truncatedFields > 0) {
    parts.push(
      `truncated (${fact.truncatedFields} field(s), omitted ${fact.omittedChars} code points; max ${fact.valueLimit} code points per value)`,
    );
  }
  if (fact.omittedKeyFields > 0) {
    parts.push(`omitted ${fact.omittedKeyFields} field(s) whose keys exceed the ${fact.keyLimit}-code-point key limit`);
  }
  if (fact.omittedBudgetFields > 0) {
    parts.push(`omitted ${fact.omittedBudgetFields} field(s) to stay within the ${fact.bytesLimit}-byte fields budget`);
  }
  return `Frontmatter fields ${parts.join(" and ")}.`;
}

function renderFrontmatterFieldsMcp(fact: FrontmatterFieldsTruncatedFact): string {
  const recovery =
    fact.rawOmittedChars === 0
      ? "Full verbatim frontmatter is included in payload.frontmatter.raw"
      : fact.rawReturned
        ? "Read line 1 with smart_read_section for the full verbatim frontmatter"
        : fact.rawOmittedByBudget
          ? "Read line 1 with smart_read_section for verbatim frontmatter"
          : "Pass frontmatter_raw=true or read line 1 with smart_read_section for verbatim frontmatter";
  return `${describeFrontmatterOmission(fact)} ${recovery}`;
}

/** MCP 英文 notices：保持既有文案与顺序；所有截断/裁剪结论来自事实，不从未交付文本推断。 */
export function renderMcpDiagnostics(facts: readonly DeliveryFact[]): string[] {
  return facts.map((fact) => {
    switch (fact.code) {
      case "search.truncated.limit":
      case "search.truncated.bytes":
        return renderSearchMcp(fact);
      case "search.context.trimmed":
        return `Context lines requested with context=${fact.requested} were trimmed by the ${fact.budgetKb} KB whole-response budget (${fact.delivered} context lines delivered; hit lines and anchors are preserved). Use smart_read_section for the complete surrounding context`;
      case "search.fixedOverhead":
        return "Fixed response overhead exhausted the budget: only hit statistics are returned; result text omitted — narrow the query or reduce context and retry";
      case "section.preamble":
        return renderPreambleMcp(fact);
      case "outline.frontmatterFieldsTruncated":
        return renderFrontmatterFieldsMcp(fact);
    }
  });
}

function renderSearchCli(
  fact: SearchTruncatedLimitFact | SearchTruncatedBytesFact | SearchContextTrimmedFact | SearchFixedOverheadFact,
): string {
  if (fact.code === "search.truncated.bytes") {
    return `${fact.totalHits} hits found, ${fact.shownHits} printed; the ${fact.budgetKb} KB whole-response budget fit only the first ${fact.shownHits}. Narrow the query, or read the owning sections with --line <N>`;
  }
  if (fact.code === "search.truncated.limit") {
    return fact.limit < fact.maxLimit
      ? `${fact.totalHits} hits found, ${fact.shownHits} printed with --limit ${fact.limit}; raise --limit (maximum ${fact.maxLimit}) to see more, or narrow the query`
      : `${fact.totalHits} hits found, ${fact.shownHits} printed; --limit is already at its maximum (${fact.maxLimit}); narrow the query`;
  }
  if (fact.code === "search.context.trimmed") {
    return `--context ${fact.requested} was trimmed by the ${fact.budgetKb} KB whole-response budget (${fact.delivered} context lines printed; hit lines and anchors are preserved). Read the complete context with smart-read <file> --line <N>`;
  }
  return `${fact.totalHits} hits found; fixed response overhead exhausted the budget, so only hit statistics are available and no result text was printed. Narrow the query or reduce --context and retry`;
}

/** CLI stderr：同一事实的 CLI 语法版本；未截断的完整 preamble 等不产生终端噪声。 */
export function renderCliDiagnostics(facts: readonly DeliveryFact[]): string[] {
  const lines: string[] = [];
  for (const fact of facts) {
    if (fact.code === "outline.frontmatterFieldsTruncated") continue;
    if (fact.code === "section.preamble") {
      if (fact.truncated) {
        lines.push(
          `preamble spans lines 1-${fact.endLine} (${fact.fullBytes} bytes); only ${fact.deliveredBytes} bytes were printed from --content-offset ${fact.offset}`,
        );
      }
      continue;
    }
    lines.push(renderSearchCli(fact));
  }
  return lines;
}
