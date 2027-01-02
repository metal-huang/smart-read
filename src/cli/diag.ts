/**
 * CLI stderr 诊断本地化（把核心层面向 MCP 的工具名与入参名改写成终端可直接照抄的 CLI 语法）。
 *
 * 只作用于 CLI stderr 诊断文本，不碰 stdout（stdout 与 MCP payload 逐字节一致），
 * 也不改核心层对 MCP 客户端返回的原始英文 error / notices。
 *
 * 安全边界：
 * - 调用表达式 `smart_read_section(...)` 按平衡括号 + 引号感知扫描，避免 `path="/tmp/foo(1).md"` 截断残片；
 * - 英文撇号（如 `section's` / `Bob's`）不被当作未闭合单引号字面量，避免吞掉后续合法翻译；
 * - 双引号字面量、独立单引号字面量、含路径分隔符的路径 token（含内部撇号如 `/tmp/bob's-doc_version.md`），
 *   以及调用方传入的精确路径字面量（支持含空格未加引号的路径）一律原样保护，永不误改用户原文。
 */

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

/**
 * 给定开头引号下标 `start`，返回配对闭合引号的下标（跳反斜杠转义）；
 * 若不是合法引号字面量（如英文撇号 `section's`）或未闭合，返回 -1。
 */
function findQuotedLiteralEnd(text: string, start: number): number {
  const quote = text[start];
  if (quote === "'" && isWordChar(text[start - 1])) return -1;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === quote && (quote === '"' || !isWordChar(text[i + 1]))) return i;
  }
  return -1;
}

/** 若 `idx` 处是合法引号字面量起点则返回其闭合下标，否则返回 -1 */
const quotedEndAt = (text: string, idx: number): number =>
  text[idx] === '"' || text[idx] === "'" ? findQuotedLiteralEnd(text, idx) : -1;

/** 从 `openIdx` 的 `(` 开始按平衡括号扫描，跳过合法引号内括号；未闭合返回 -1 */
function findBalancedParenEnd(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const qEnd = quotedEndAt(text, i);
    if (qEnd !== -1) {
      i = qEnd;
      continue;
    }
    if (text[i] === "(") {
      depth++;
    } else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 仅保留参数串中合法引号之外的片段，避免误读路径或标题里的同名子串 */
function stripQuotedLiterals(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const qEnd = quotedEndAt(text, i);
    if (qEnd !== -1) {
      i = qEnd;
      out += " ";
      continue;
    }
    out += text[i];
  }
  return out;
}

/** 把 `smart_read_section(section_line=1, depth=1, ...)` 改写为 `smart-read <file> --line 1 --depth 1` */
function rewriteSectionCall(rawArgs: string): string {
  const safeArgs = stripQuotedLiterals(rawArgs);
  const parts = ["smart-read <file>"];
  const specs: Array<[RegExp, string]> = [
    [/\bsection_line=(\d+)/, "--line"],
    [/\bdepth=(\d+)/, "--depth"],
    [/\bcontent_offset=(\d+)/, "--content-offset"],
    [/\bstart_from_line=(\d+)/, "--start-from-line"],
  ];
  for (const [pattern, flag] of specs) {
    const value = pattern.exec(safeArgs)?.[1];
    if (value !== undefined) parts.push(`${flag} ${value}`);
  }
  return parts.join(" ");
}

const SECTION_CALL_MARKER = "smart_read_section(";

/** 判断 `idx` 是否为可独立改写的 `smart_read_section(...)` 起点，命中则返回闭合 `)` 下标 */
function matchBalancedSectionCall(text: string, idx: number): number {
  if (!text.startsWith(SECTION_CALL_MARKER, idx)) return -1;
  if (idx > 0 && /[A-Za-z0-9_./\\-]/.test(text[idx - 1])) return -1;
  return findBalancedParenEnd(text, idx + SECTION_CALL_MARKER.length - 1);
}

/** 先处理所有平衡的 `smart_read_section(...)` 调用表达式，保持其余文本不变 */
function replaceBalancedSectionCalls(text: string): string {
  let out = "";
  let cursor = 0;
  for (let i = 0; i < text.length; i++) {
    const qEnd = quotedEndAt(text, i);
    if (qEnd !== -1) {
      i = qEnd;
      continue;
    }
    const closeIdx = matchBalancedSectionCall(text, i);
    if (closeIdx === -1) continue;
    out += text.slice(cursor, i);
    out += rewriteSectionCall(text.slice(i + SECTION_CALL_MARKER.length, closeIdx));
    cursor = closeIdx + 1;
    i = closeIdx;
  }
  return out + text.slice(cursor);
}

/** 仅改写非引号、非路径的纯散文片段中的 MCP 工具名与入参名 */
function rewriteUnprotectedProse(prose: string): string {
  return prose
    .replace(/\bsmart_read_section\b/g, "smart-read <file> --line <N>")
    .replace(/\bsmart_read_outline\b/g, "smart-read <file>")
    .replace(/\bsmart_read_search\b/g, "smart-read <file> --search <query>")
    .replace(/\bsection_line=(\d+)/g, "--line $1")
    .replace(/\bstart_from_line=(\d+)/g, "--start-from-line $1")
    .replace(/\bcontent_offset=(\d+)/g, "--content-offset $1")
    .replace(/\boutline_from_line=(\d+)/g, "--outline-from-line $1")
    .replace(/\blimit=(\d+)/g, "--limit $1")
    .replace(/\bcontext=(\d+)/g, "--context $1")
    .replace(/\brank=(bm25|structure)\b/g, "--rank $1")
    .replace(/\bdepth=(\d+)/g, "--depth $1")
    .replace(/\bsection_line\b/g, "--line")
    .replace(/\bstart_from_line\b/g, "--start-from-line")
    .replace(/\bcontent_offset\b/g, "--content-offset")
    .replace(/\boutline_from_line\b/g, "--outline-from-line")
    .replace(/\bdoc_version\b/g, "--doc-version")
    .replace(/\bcase_sensitive\b/g, "--case-sensitive");
}

/**
 * 匹配需原样保护的片段：
 * 1. 双引号字面量 `"..."`
 * 2. 边界独立的单引号字面量 `'...'`（不匹配英文撇号 `section's` / `Bob's`）
 * 3. 含 `/` 或 `\` 的路径 token（允许路径内部出现词内撇号如 `/tmp/bob's-doc_version.md`）
 */
const PROTECTED_SPAN_SOURCE =
  "\"(?:\\\\.|[^\"\\\\])*\"|(?<![A-Za-z0-9_])'(?:\\\\.|[^'\\\\])*'(?![A-Za-z0-9_])|[^\\s\"'()]*[/\\\\](?:[^\\s\"']|'(?=[A-Za-z0-9_]))+";

/** 在 `idx` 处先识别受保护片段（调用方精确路径优先，其次原字面量/路径形态）；无命中返回 -1 */
function protectedEndAt(
  text: string,
  idx: number,
  protectedLiterals: readonly string[],
  protectedSpan: RegExp,
): number {
  for (const literal of protectedLiterals) {
    if (text.startsWith(literal, idx)) return idx + literal.length;
  }
  protectedSpan.lastIndex = idx;
  const span = protectedSpan.exec(text);
  return span !== null && span[0].length > 0 ? idx + span[0].length : -1;
}

/** 精确路径在全文中的覆盖区间。普通路径匹配不得从区间前起步并跨进区间。 */
function literalRanges(text: string, literals: readonly string[]): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  for (const literal of literals) {
    let from = 0;
    while (from <= text.length - literal.length) {
      const at = text.indexOf(literal, from);
      if (at < 0) break;
      ranges.push([at, at + literal.length]);
      from = at + Math.max(literal.length, 1);
    }
  }
  return ranges;
}

function rangeAt(ranges: ReadonlyArray<readonly [number, number]>, idx: number): readonly [number, number] | undefined {
  return ranges.find(([start, end]) => idx >= start && idx < end);
}

function crossesRange(ranges: ReadonlyArray<readonly [number, number]>, start: number, end: number): boolean {
  return ranges.some(([from, to]) => start < to && end > from && !(start >= from && end <= to));
}

type ScanHit = { kind: "none" } | { kind: "skip" } | { kind: "protect"; end: number } | { kind: "call"; end: number };

/** 当前下标的保护片段或调用表达式；跨进精确路径区间的匹配改为逐字跳过。 */
function scanAt(
  message: string,
  idx: number,
  scan: { literals: readonly string[]; protectedSpan: RegExp; ranges: ReadonlyArray<readonly [number, number]> },
): ScanHit {
  const covered = rangeAt(scan.ranges, idx);
  if (covered !== undefined) return { kind: "protect", end: covered[1] };
  const protectedEnd = protectedEndAt(message, idx, scan.literals, scan.protectedSpan);
  if (protectedEnd !== -1 && crossesRange(scan.ranges, idx, protectedEnd)) return { kind: "skip" };
  if (protectedEnd !== -1) return { kind: "protect", end: protectedEnd };
  const callEnd = matchBalancedSectionCall(message, idx);
  if (callEnd === -1) return { kind: "none" };
  if (crossesRange(scan.ranges, idx, callEnd + 1)) return { kind: "skip" };
  return { kind: "call", end: callEnd };
}

/** 将 MCP 诊断句中的工具名与 snake_case 入参名翻译为 CLI 等价表达，同时保护路径与引号原文 */
export function adaptDiagForCli(message: string, protectedLiterals?: readonly string[]): string {
  const literals = [...new Set((protectedLiterals ?? []).filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  const protectedSpan = new RegExp(PROTECTED_SPAN_SOURCE, "y");
  const ranges = literalRanges(message, literals);
  let out = "";
  let proseStart = 0;
  for (let i = 0; i < message.length;) {
    const hit = scanAt(message, i, { literals, protectedSpan, ranges });
    if (hit.kind === "none" || hit.kind === "skip") {
      i++;
      continue;
    }
    if (i > proseStart) {
      out += rewriteUnprotectedProse(replaceBalancedSectionCalls(message.slice(proseStart, i)));
    }
    if (hit.kind === "protect") {
      out += message.slice(i, hit.end);
      i = hit.end;
    } else {
      out += rewriteSectionCall(message.slice(i + SECTION_CALL_MARKER.length, hit.end));
      i = hit.end + 1;
    }
    proseStart = i;
  }
  if (proseStart < message.length) {
    out += rewriteUnprotectedProse(replaceBalancedSectionCalls(message.slice(proseStart)));
  }
  return out;
}
