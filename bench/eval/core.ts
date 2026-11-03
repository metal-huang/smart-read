import { isAbsolute } from "node:path";
import type { OutlineEntry } from "../../src/types.js";

export type Strategy = "full" | "atomic" | "smartread";
export type LineRange = [number, number];

export interface EvalCase {
  id: string;
  path: string;
  question: string;
  query_terms: string[];
  answer: string;
  target_section: { line: number; heading: string };
  evidence: Array<{ line: number; snippet: string }>;
}

export interface ExchangeBytes {
  operation: string;
  request_bytes: number;
  response_bytes: number;
  delivered_bytes: number;
}

export interface ByteAccounting {
  task_bytes: number;
  request_bytes: number;
  response_bytes: number;
  delivered_bytes: number;
  common_total_bytes: number;
  tools_list_bytes: number | null;
  instructions_bytes: number | null;
  smartread_total_bytes: number | null;
}

export interface EvalResult {
  case_id: string;
  path: string;
  strategy: Strategy;
  first_line: boolean;
  rounds: number;
  section_hit: boolean;
  evidence_hit: boolean;
  selected_line_range: LineRange;
  delivered_line_ranges: LineRange[];
  exchanges: ExchangeBytes[];
  bytes: ByteAccounting;
}

export interface AtomicHit {
  line: number;
  score: number;
  text: string;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
export const textBytes = (value: string): number => Buffer.byteLength(value, "utf8");

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function positiveLine(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive integer`);
  return value as number;
}

function requiredArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be non-empty`);
  return value;
}

function parseEvidence(value: unknown, caseIndex: number): EvalCase["evidence"] {
  return requiredArray(value, `cases[${caseIndex}].evidence`).map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`cases[${caseIndex}].evidence[${index}] must be an object`);
    }
    const evidence = item as Record<string, unknown>;
    return {
      line: positiveLine(evidence.line, `cases[${caseIndex}].evidence[${index}].line`),
      snippet: requiredString(evidence.snippet, `cases[${caseIndex}].evidence[${index}].snippet`),
    };
  });
}

function parseCase(value: unknown, index: number): EvalCase {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`cases[${index}] must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const path = requiredString(raw.path, `cases[${index}].path`);
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw new Error(`cases[${index}].path must stay relative to corpus root`);
  }
  if (!/\.(?:md|markdown)$/i.test(path)) throw new Error(`cases[${index}].path must be Markdown`);
  const target = raw.target_section as Record<string, unknown> | undefined;
  if (typeof target !== "object" || target === null || Array.isArray(target)) {
    throw new Error(`cases[${index}].target_section must be an object`);
  }
  return {
    id: requiredString(raw.id, `cases[${index}].id`),
    path,
    question: requiredString(raw.question, `cases[${index}].question`),
    query_terms: requiredArray(raw.query_terms, `cases[${index}].query_terms`).map((term, i) =>
      requiredString(term, `cases[${index}].query_terms[${i}]`),
    ),
    answer: requiredString(raw.answer, `cases[${index}].answer`),
    target_section: {
      line: positiveLine(target.line, `cases[${index}].target_section.line`),
      heading: requiredString(target.heading, `cases[${index}].target_section.heading`),
    },
    evidence: parseEvidence(raw.evidence, index),
  };
}

export function parseCases(value: unknown): EvalCase[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("cases must be a non-empty array");
  const cases = value.map(parseCase);
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error("case ids must be unique");
  return cases;
}

export function validateCaseSource(testCase: EvalCase, source: string, targetRange: LineRange): void {
  const lines = source.split(/\r?\n/);
  const target = testCase.target_section;
  if (lines[target.line - 1] !== target.heading) {
    throw new Error(`${testCase.id}: target heading drifted at line ${target.line}`);
  }
  if (targetRange[0] !== target.line) throw new Error(`${testCase.id}: target section is absent from the outline`);
  for (const evidence of testCase.evidence) {
    if (!lines[evidence.line - 1]?.includes(evidence.snippet)) {
      throw new Error(`${testCase.id}: evidence drifted at line ${evidence.line}`);
    }
    if (evidence.line < targetRange[0] || evidence.line > targetRange[1]) {
      throw new Error(`${testCase.id}: evidence line ${evidence.line} is outside the target section`);
    }
  }
}

export function countTerm(haystack: string, needle: string): number {
  const text = haystack.toLocaleLowerCase();
  const term = needle.toLocaleLowerCase();
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at < 0) return count;
    count++;
    from = at + term.length;
  }
}

export function atomicSearch(lines: readonly string[], queryTerms: readonly string[]): AtomicHit[] {
  return lines
    .map((text, index) => ({
      line: index + 1,
      score: queryTerms.reduce((sum, term) => sum + countTerm(text, term), 0),
      text,
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.line - b.line);
}

export function selectAtomicLine(lines: readonly string[], queryTerms: readonly string[]): number {
  const best = atomicSearch(lines, queryTerms)[0];
  if (!best) throw new Error(`atomic search found no line for ${queryTerms.join(" ")}`);
  return best.line;
}

export function atomicWindow(lineCount: number, hitLine: number): LineRange {
  if (!Number.isInteger(hitLine) || hitLine < 1 || hitLine > lineCount) throw new Error("atomic hit line is invalid");
  return [Math.max(1, hitLine - 20), Math.min(lineCount, hitLine + 20)];
}

export function scoreOutlineEntry(entry: OutlineEntry, queryTerms: readonly string[]): number {
  const score = (text: string, weight: number) =>
    queryTerms.reduce((sum, term) => sum + countTerm(text, term) * weight, 0);
  return score(entry.title, 4) + score(entry.tags.join(" "), 2) + score(entry.summary_preview, 1);
}

export function selectOutlineEntry(
  entries: readonly OutlineEntry[],
  queryTerms: readonly string[],
): OutlineEntry | null {
  let best: OutlineEntry | null = null;
  let bestScore = 0;
  for (const entry of entries) {
    const score = scoreOutlineEntry(entry, queryTerms);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

export function coversAll(range: LineRange, evidence: ReadonlyArray<{ line: number }>): boolean {
  return evidence.every((item) => item.line >= range[0] && item.line <= range[1]);
}

export function deliveredRange(content: string, startLine: number): LineRange {
  if (content.length === 0) return [startLine, startLine - 1];
  const newlines = (content.match(/\n/g) ?? []).length;
  const physicalLines = 1 + newlines - (content.endsWith("\n") ? 1 : 0);
  return [startLine, startLine + physicalLines - 1];
}

export function makeExchange(operation: string, request: unknown, response: unknown, delivered = ""): ExchangeBytes {
  return {
    operation,
    request_bytes: jsonBytes(request),
    response_bytes: jsonBytes(response),
    delivered_bytes: textBytes(delivered),
  };
}

export function makeAccounting(
  task: unknown,
  exchanges: readonly ExchangeBytes[],
  fixed?: { toolsListBytes: number; instructions: string },
): ByteAccounting {
  const sum = (key: "request_bytes" | "response_bytes" | "delivered_bytes") =>
    exchanges.reduce((total, exchange) => total + exchange[key], 0);
  const taskBytes = jsonBytes(task);
  const requestBytes = sum("request_bytes");
  const responseBytes = sum("response_bytes");
  const common = taskBytes + requestBytes + responseBytes;
  return {
    task_bytes: taskBytes,
    request_bytes: requestBytes,
    response_bytes: responseBytes,
    delivered_bytes: sum("delivered_bytes"),
    common_total_bytes: common,
    tools_list_bytes: fixed?.toolsListBytes ?? null,
    instructions_bytes: fixed ? textBytes(fixed.instructions) : null,
    smartread_total_bytes: fixed ? common + fixed.toolsListBytes + textBytes(fixed.instructions) : null,
  };
}

function assertFixedAccounting(result: EvalResult, common: number): void {
  const bytes = result.bytes;
  if (result.strategy === "smartread") {
    const fixed = [bytes.tools_list_bytes, bytes.instructions_bytes, bytes.smartread_total_bytes];
    if (fixed.some((value) => value === null))
      throw new Error(`${result.case_id}: SmartRead fixed injection is missing`);
    const complete = common + bytes.tools_list_bytes! + bytes.instructions_bytes!;
    if (bytes.smartread_total_bytes !== complete) throw new Error(`${result.case_id}: complete byte total is wrong`);
    return;
  }
  const unexpectedFixed = [bytes.tools_list_bytes, bytes.instructions_bytes, bytes.smartread_total_bytes].some(
    (value) => value !== null,
  );
  if (unexpectedFixed || bytes.response_bytes === 0 || bytes.delivered_bytes === 0) {
    throw new Error(`${result.case_id}: non-SmartRead byte accounting is invalid`);
  }
}

export function assertByteAccounting(result: EvalResult): void {
  const bytes = result.bytes;
  const sum = (key: "request_bytes" | "response_bytes" | "delivered_bytes") =>
    result.exchanges.reduce((total, exchange) => total + exchange[key], 0);
  if (
    bytes.request_bytes !== sum("request_bytes") ||
    bytes.response_bytes !== sum("response_bytes") ||
    bytes.delivered_bytes !== sum("delivered_bytes")
  ) {
    throw new Error(`${result.case_id}/${result.strategy}: exchange byte totals do not reconcile`);
  }
  const common = bytes.task_bytes + bytes.request_bytes + bytes.response_bytes;
  if (bytes.common_total_bytes !== common) throw new Error(`${result.case_id}: common byte total is wrong`);
  assertFixedAccounting(result, common);
}

export function summarize(results: readonly EvalResult[]) {
  const keys = new Map<string, EvalResult[]>();
  for (const result of results) {
    const key = `${result.strategy}/${result.first_line ? "on" : "off"}`;
    keys.set(key, [...(keys.get(key) ?? []), result]);
  }
  return [...keys].map(([group, rows]) => ({
    group,
    cases: rows.length,
    common_total_bytes: rows.reduce((sum, row) => sum + row.bytes.common_total_bytes, 0),
    smartread_total_bytes: rows.every((row) => row.bytes.smartread_total_bytes !== null)
      ? rows.reduce((sum, row) => sum + row.bytes.smartread_total_bytes!, 0)
      : null,
    delivered_bytes: rows.reduce((sum, row) => sum + row.bytes.delivered_bytes, 0),
    average_rounds: rows.reduce((sum, row) => sum + row.rounds, 0) / rows.length,
    section_hit_rate: rows.filter((row) => row.section_hit).length / rows.length,
    evidence_hit_rate: rows.filter((row) => row.evidence_hit).length / rows.length,
  }));
}
