/**
 * 查询语法解析。
 *
 * 把 `query` 解析成二选一的规格：
 * - term 模式：按空白切 token，每个 token 可带 `-`（排除）/`+`（必需）前缀与
 *   `title|body|tag:` 字段限定；`\-`/`\+`/`\:` 逃逸，`"…"` 引号内不解析任何 sigil。
 * - 正则模式：整条 query 去空白后形如 `/pattern/flags` 时，只取 pattern/flags 编译成 JS RegExp。
 *
 * `usedSyntax=false` 表示这条 query 不含任何语法符号（无 +/- 前缀、无字段前缀、无反斜杠、无引号）——
 * 调用方据此走原样切词管线，保证默认查询行为不变。
 *
 * 本模块只负责解析与护栏，不依赖文档；正则护栏（长度/高危结构/编译）在此完成，
 * 命中即返回人类可读错误供 server 转 -32602。零新增依赖（JS 内置 RegExp）。
 */

import { cpLength } from "../util/text/codePoints.js";

export type QueryField = "title" | "body" | "tag";

/** 一个 term 子句（可能是 plain/required/excluded + 可选字段限定）；raw 是去引号、未逃逸还原前的原文 */
export interface TermClause {
  raw: string;
  field?: QueryField;
  required: boolean;
  excluded: boolean;
}

export interface TermQuerySpec {
  mode: "terms";
  clauses: TermClause[];
  /** 是否出现任何语法符号：false = 走原样切词管线 */
  usedSyntax: boolean;
}

interface RegexQuerySpec {
  mode: "regex";
  /** 编译成功的 RegExp（g/y 已被忽略，保证逐行 test 无 lastIndex 状态） */
  regex: RegExp;
  pattern: string;
}

type QuerySpec = TermQuerySpec | RegexQuerySpec;

export type QuerySyntaxResult = { ok: true; spec: QuerySpec } | { ok: false; error: string };

/** 正则 pattern 的码位上限 */
const REGEX_PATTERN_MAX_CODEPOINTS = 200;
/** flags 只允许这六个字符；g/y 被忽略 */
const ALLOWED_FLAGS = "imsugy";

type CodepointRange = readonly [number, number];

type QuantAtom = { kind: "charset"; ranges: CodepointRange[]; isWildcard?: boolean } | { kind: "opaque"; raw: string };

const MAX_CODEPOINT = 0x10ffff;
const R_DIGIT: CodepointRange[] = [[48, 57]];
const R_WORD: CodepointRange[] = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
];
const R_SPACE: CodepointRange[] = [
  [9, 13],
  [32, 32],
  [160, 160],
];
const R_DOT: CodepointRange[] = invertRanges([
  [10, 10],
  [13, 13],
]);
const SHORTHAND_RANGES: Record<string, CodepointRange[]> = {
  d: R_DIGIT,
  D: invertRanges(R_DIGIT),
  w: R_WORD,
  W: invertRanges(R_WORD),
  s: R_SPACE,
  S: invertRanges(R_SPACE),
};
const CONTROL_CHAR_CP: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13, 0: 0 };
const QUANT_START_CHARS = new Set(["*", "+", "?", "{"]);

/** 把 token 内的 `\-` `\+` `\:` 还原成字面字符；其余反斜杠原样保留（交由切词器忽略标点） */
function unescapeSigils(s: string): string {
  return s.replace(/\\([-+:])/g, "$1");
}

function mergeRanges(ranges: CodepointRange[]): CodepointRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    const [lo, hi] = sorted[i];
    if (lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}

function invertRanges(ranges: CodepointRange[]): CodepointRange[] {
  const out: CodepointRange[] = [];
  let cursor = 0;
  for (const [lo, hi] of mergeRanges(ranges)) {
    if (cursor < lo) out.push([cursor, lo - 1]);
    cursor = hi + 1;
  }
  if (cursor <= MAX_CODEPOINT) out.push([cursor, MAX_CODEPOINT]);
  return out;
}

function expandAsciiCase(ranges: CodepointRange[]): CodepointRange[] {
  const out: CodepointRange[] = [];
  for (const [lo, hi] of ranges) {
    out.push([lo, hi]);
    const uLo = Math.max(lo, 65);
    const uHi = Math.min(hi, 90);
    if (uLo <= uHi) out.push([uLo + 32, uHi + 32]);
    const lLo = Math.max(lo, 97);
    const lHi = Math.min(hi, 122);
    if (lLo <= lHi) out.push([lLo - 32, lHi - 32]);
  }
  return mergeRanges(out);
}

function rangesOverlap(a: readonly CodepointRange[], b: readonly CodepointRange[]): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i][1] < b[j][0]) i++;
    else if (b[j][1] < a[i][0]) j++;
    else return true;
  }
  return false;
}

function atomsOverlap(a: QuantAtom, b: QuantAtom): boolean {
  if (a.kind === "charset" && b.kind === "charset") return rangesOverlap(a.ranges, b.ranges);
  if (a.kind === "opaque" && b.kind === "opaque") return a.raw === b.raw;
  return (a.kind === "charset" && a.isWildcard === true) || (b.kind === "charset" && b.isWildcard === true);
}

interface EscapeInfo {
  next: number;
  cp?: number;
  ranges?: CodepointRange[];
  opaque?: boolean;
  isAssertion?: boolean;
  isBackref?: boolean;
}

function readHexEscape(pattern: string, i: number): EscapeInfo {
  const m = /^(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4}))/.exec(pattern.slice(i + 1));
  if (!m) return { next: i + 2, cp: pattern.charCodeAt(i + 1) };
  const hex = m[1] ?? m[2] ?? m[3];
  return { next: i + 1 + m[0].length, cp: Math.min(parseInt(hex, 16), MAX_CODEPOINT) };
}

function readOutsideClassEscape(pattern: string, i: number, ch: string): EscapeInfo | null {
  if ((ch >= "1" && ch <= "9") || (ch === "k" && pattern[i + 2] === "<")) return { next: i + 2, isBackref: true };
  if (ch === "b" || ch === "B") return { next: i + 2, isAssertion: true };
  return null;
}

function readNamedEscape(pattern: string, i: number, ch: string): EscapeInfo | null {
  if (ch in SHORTHAND_RANGES) return { next: i + 2, ranges: SHORTHAND_RANGES[ch] };
  if (ch in CONTROL_CHAR_CP) return { next: i + 2, cp: CONTROL_CHAR_CP[ch] };
  if ((ch === "p" || ch === "P") && pattern[i + 2] === "{") {
    const close = pattern.indexOf("}", i + 3);
    return { next: close >= 0 ? close + 1 : i + 2, opaque: true };
  }
  return ch === "x" || ch === "u" ? readHexEscape(pattern, i) : null;
}

function readEscape(pattern: string, i: number, inClass: boolean): EscapeInfo {
  const ch = pattern[i + 1];
  if (ch === undefined) return { next: i + 1 };
  if (!inClass) {
    const special = readOutsideClassEscape(pattern, i, ch);
    if (special !== null) return special;
  } else if (ch === "b") {
    return { next: i + 2, cp: 8 };
  }
  const named = readNamedEscape(pattern, i, ch);
  if (named !== null) return named;
  const cp = pattern.codePointAt(i + 1)!;
  return { next: i + 1 + (cp > 0xffff ? 2 : 1), cp };
}

function readClassUnit(pattern: string, j: number): EscapeInfo {
  if (pattern[j] === "\\") return readEscape(pattern, j, true);
  const cp = pattern.codePointAt(j)!;
  return { next: j + (cp > 0xffff ? 2 : 1), cp };
}

function tryReadClassRangeEnd(pattern: string, j: number, lo: number): { cp: number; next: number } | null {
  if (pattern[j] !== "-" || j + 1 >= pattern.length || pattern[j + 1] === "]") return null;
  const second = readClassUnit(pattern, j + 1);
  return second.cp !== undefined && lo <= second.cp ? { cp: second.cp, next: second.next } : null;
}

function appendClassItem(pattern: string, j: number, ranges: CodepointRange[]): { next: number; opaque: boolean } {
  const first = readClassUnit(pattern, j);
  if (first.opaque) return { next: first.next, opaque: true };
  if (first.ranges) {
    ranges.push(...first.ranges);
    return { next: first.next, opaque: false };
  }
  if (first.cp === undefined) return { next: first.next, opaque: false };
  const rangeEnd = tryReadClassRangeEnd(pattern, first.next, first.cp);
  if (rangeEnd !== null) {
    ranges.push([first.cp, rangeEnd.cp]);
    return { next: rangeEnd.next, opaque: false };
  }
  ranges.push([first.cp, first.cp]);
  return { next: first.next, opaque: false };
}

function parseCharClass(pattern: string, start: number, ignoreCase: boolean): { next: number; atom: QuantAtom } {
  let j = start + 1;
  const negated = pattern[j] === "^";
  if (negated) j++;
  const ranges: CodepointRange[] = [];
  let hasOpaque = false;
  while (j < pattern.length && pattern[j] !== "]") {
    const step = appendClassItem(pattern, j, ranges);
    j = step.next;
    if (step.opaque) hasOpaque = true;
  }
  const end = j < pattern.length ? j + 1 : j;
  if (hasOpaque) return { next: end, atom: { kind: "opaque", raw: pattern.slice(start, end) } };
  const normalized = ignoreCase ? expandAsciiCase(ranges) : mergeRanges(ranges);
  return { next: end, atom: { kind: "charset", ranges: negated ? invertRanges(normalized) : normalized } };
}

function singleCharAtom(cp: number, ignoreCase: boolean): QuantAtom {
  const ranges: CodepointRange[] = [[cp, cp]];
  return { kind: "charset", ranges: ignoreCase ? expandAsciiCase(ranges) : ranges };
}

function readEscapeAtom(
  pattern: string,
  i: number,
  ignoreCase: boolean,
): { next: number; atom: QuantAtom | null; isBackref?: boolean } {
  const esc = readEscape(pattern, i, false);
  if (esc.isBackref) return { next: esc.next, atom: null, isBackref: true };
  if (esc.isAssertion) return { next: esc.next, atom: null };
  if (esc.opaque) return { next: esc.next, atom: { kind: "opaque", raw: pattern.slice(i, esc.next) } };
  if (esc.ranges) return { next: esc.next, atom: { kind: "charset", ranges: esc.ranges } };
  if (esc.cp !== undefined) return { next: esc.next, atom: singleCharAtom(esc.cp, ignoreCase) };
  return { next: esc.next, atom: null };
}

function readSimpleAtom(
  pattern: string,
  i: number,
  ignoreCase: boolean,
): { next: number; atom: QuantAtom | null; isBackref?: boolean } {
  const ch = pattern[i];
  if (ch === "\\") return readEscapeAtom(pattern, i, ignoreCase);
  if (ch === "[") return parseCharClass(pattern, i, ignoreCase);
  if (ch === ".") return { next: i + 1, atom: { kind: "charset", ranges: R_DOT, isWildcard: true } };
  if (ch === "^" || ch === "$") return { next: i + 1, atom: null };
  const cp = pattern.codePointAt(i)!;
  return { next: i + (cp > 0xffff ? 2 : 1), atom: singleCharAtom(cp, ignoreCase) };
}

/** 跳过 `(` 后的分组前缀（`(?:` / `(?=` / `(?!` / `(?<=` / `(?<!` / `(?<name>`），并报告是否零宽环视 */
function consumeGroupPrefix(pattern: string, i: number): { next: number; isLookaround: boolean } {
  if (pattern[i + 1] !== "?") return { next: i + 1, isLookaround: false };
  const c2 = pattern[i + 2];
  if (c2 === ":") return { next: i + 3, isLookaround: false };
  if (c2 === "=" || c2 === "!") return { next: i + 3, isLookaround: true };
  if (c2 === "<") {
    const c3 = pattern[i + 3];
    if (c3 === "=" || c3 === "!") return { next: i + 4, isLookaround: true };
    const gt = pattern.indexOf(">", i + 3);
    if (gt >= 0) return { next: gt + 1, isLookaround: false };
  }
  return { next: i + 2, isLookaround: true };
}

/** 解析紧跟在原子后的量词（含可选惰性 `?`），区分是否有上界；不是量词返回 null */
function readQuantifier(pattern: string, from: number): { end: number; unbounded: boolean } | null {
  const ch = pattern[from];
  if (ch === "*" || ch === "+") return { end: pattern[from + 1] === "?" ? from + 2 : from + 1, unbounded: true };
  if (ch === "?") return { end: pattern[from + 1] === "?" ? from + 2 : from + 1, unbounded: false };
  if (ch !== "{") return null;
  const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(from));
  if (!m) return null;
  const after = from + m[0].length;
  return { end: pattern[after] === "?" ? after + 1 : after, unbounded: m[2] !== undefined && m[3] === "" };
}

/** 下标处是否直接是一个量词起始字符（* + {）；JS 正则无 /x 模式，空白不跳过 */
function isQuantifierAt(pattern: string, from: number): boolean {
  const c = pattern[from];
  return c === "*" || c === "+" || c === "{";
}

interface GroupState {
  hasQuant: boolean;
  hasAlt: boolean;
  entryPrev: QuantAtom | null;
  start: number;
}

interface ScanState {
  stack: GroupState[];
  hasQuant: boolean;
  hasAlt: boolean;
  prevUnbounded: QuantAtom | null;
  i: number;
}

const EMPTY_GROUP: GroupState = { hasQuant: false, hasAlt: false, entryPrev: null, start: 0 };

function handleGroupOpen(pattern: string, st: ScanState): void {
  const { next, isLookaround } = consumeGroupPrefix(pattern, st.i);
  st.stack.push({ hasQuant: st.hasQuant, hasAlt: st.hasAlt, entryPrev: st.prevUnbounded, start: st.i });
  st.hasQuant = false;
  st.hasAlt = false;
  if (isLookaround) st.prevUnbounded = null;
  st.i = next;
}

function advanceAfterGroupClose(
  pattern: string,
  st: ScanState,
  closed: { parent: GroupState; groupHasAlt: boolean; innerPrev: QuantAtom | null },
): boolean {
  const quant = readQuantifier(pattern, st.i + 1);
  if (quant !== null) st.hasQuant = true;
  if (quant?.unbounded) {
    const groupAtom: QuantAtom = { kind: "opaque", raw: pattern.slice(closed.parent.start, st.i + 1) };
    if (closed.parent.entryPrev !== null && atomsOverlap(closed.parent.entryPrev, groupAtom)) return true;
    st.prevUnbounded = groupAtom;
    st.i = quant.end;
    return false;
  }
  st.prevUnbounded = quant !== null || closed.groupHasAlt ? null : closed.innerPrev;
  st.i = quant ? quant.end : st.i + 1;
  return false;
}

function handleGroupClose(pattern: string, st: ScanState): boolean {
  const groupHasQuant = st.hasQuant;
  const groupHasAlt = st.hasAlt;
  const innerPrev = st.prevUnbounded;
  const parent = st.stack.pop() ?? EMPTY_GROUP;
  if ((groupHasQuant || groupHasAlt) && isQuantifierAt(pattern, st.i + 1)) return true;
  st.hasQuant = parent.hasQuant || groupHasQuant;
  st.hasAlt = parent.hasAlt || groupHasAlt;
  return advanceAfterGroupClose(pattern, st, { parent, groupHasAlt, innerPrev });
}

function handleAtomStep(pattern: string, st: ScanState, ignoreCase: boolean): boolean {
  const { next, atom, isBackref } = readSimpleAtom(pattern, st.i, ignoreCase);
  if (isBackref) return true;
  const quant = atom !== null ? readQuantifier(pattern, next) : null;
  if (quant === null) {
    st.prevUnbounded = null;
    st.i = next;
    return false;
  }
  st.hasQuant = true;
  if (quant.unbounded) {
    if (st.prevUnbounded !== null && atomsOverlap(st.prevUnbounded, atom!)) return true;
    st.prevUnbounded = atom;
  } else {
    st.prevUnbounded = null;
  }
  st.i = quant.end;
  return false;
}

function handleQuantifierOrAtom(pattern: string, st: ScanState, ignoreCase: boolean): boolean {
  const quant = readQuantifier(pattern, st.i);
  if (quant === null) return handleAtomStep(pattern, st, ignoreCase);
  st.hasQuant = true;
  st.prevUnbounded = null;
  st.i = quant.end;
  return false;
}

function stepDangerousScan(pattern: string, st: ScanState, ignoreCase: boolean): boolean {
  const ch = pattern[st.i];
  if (ch === "(") {
    handleGroupOpen(pattern, st);
    return false;
  }
  if (ch === ")") return handleGroupClose(pattern, st);
  if (ch === "|") {
    st.hasAlt = true;
    st.prevUnbounded = st.stack.length > 0 ? st.stack[st.stack.length - 1].entryPrev : null;
    st.i++;
    return false;
  }
  return QUANT_START_CHARS.has(ch)
    ? handleQuantifierOrAtom(pattern, st, ignoreCase)
    : handleAtomStep(pattern, st, ignoreCase);
}

/**
 * 高危结构静态扫描（尽力而为，拦截常见指数/多项式回溯写法）：
 * - **嵌套量词**：外层量词作用在内部含量词的分组上即拒，量词标记沿分组闭合向父组传播
 *   （覆盖 `((a+))+$`、`(((a+)))+`、`(a{1,3})+`、`(\w+\s?)*$` 等）。
 * - **量化交替**：量词作用于含顶层 `|` 的分组即拒（如 `(a|aa)+$`、`(a|ab)+c`），`|` 标记向父组传播。
 * - **反向引用**：字符类之外的 `\1`..`\9` 或命名反向引用 `\k<...>` 一律拒绝。
 * - **相邻重叠无界量词**：连续两个无界量词（`*`/`+`/`{m,}`）的原子字符集可能相交即拒
 *   （如 `.*.*`、`\w+\w+`、`a+a+`、`[a-z]+[a-z]+`），不相交的实用模式（如 `/^##\s+\w+/`、`/(a+) +/`）放行。
 */
function hasDangerousStructure(pattern: string, ignoreCase = false): boolean {
  const st: ScanState = { stack: [], hasQuant: false, hasAlt: false, prevUnbounded: null, i: 0 };
  while (st.i < pattern.length) {
    if (stepDangerousScan(pattern, st, ignoreCase)) return true;
  }
  return false;
}

/** 尝试按 `/pattern/flags` 解析；返回 null 表示“不像正则模式”，退回 term 模式 */
// eslint-disable-next-line complexity -- 正则入口串接长度/空/高危/编译四道校验，顺序清晰，拆成小函数反而看不出拦截次序
function tryRegex(trimmed: string): QuerySyntaxResult | null {
  if (!trimmed.startsWith("/")) return null;
  const last = trimmed.lastIndexOf("/");
  if (last <= 0) return null;
  const flags = trimmed.slice(last + 1);
  // 尾部必须是纯字母，且只能是允许/忽略的 flag 集合；否则当作普通词（如 `/usr/bin` 不当正则）
  if (flags.length > 0 && !/^[a-z]+$/.test(flags)) return null;
  for (const f of flags) if (!ALLOWED_FLAGS.includes(f)) return null;
  const pattern = trimmed.slice(1, last);
  if (pattern.length === 0) {
    return {
      ok: false,
      error:
        "Regular expression pattern must not be empty; use // only if you really mean to match every line, but empty patterns are rejected",
    };
  }
  const patternCodepoints = cpLength(pattern);
  if (patternCodepoints > REGEX_PATTERN_MAX_CODEPOINTS) {
    return {
      ok: false,
      error: `Regular expression pattern is ${patternCodepoints} code points; the limit is ${REGEX_PATTERN_MAX_CODEPOINTS}. Simplify the pattern and retry`,
    };
  }
  if (hasDangerousStructure(pattern, flags.includes("i"))) {
    return {
      ok: false,
      error:
        "Regular expression looks prone to catastrophic backtracking (nested quantifier such as (a+)+, quantified alternation such as (a|aa)+, backreference, or adjacent overlapping quantifiers); simplify the pattern and retry",
    };
  }
  const jsFlags = [...new Set([...flags].filter((f) => f !== "g" && f !== "y"))].join("");
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, jsFlags);
  } catch (e) {
    return {
      ok: false,
      error: `Regular expression failed to compile: ${(e as Error).message}. Fix the pattern syntax and retry`,
    };
  }
  return { ok: true, spec: { mode: "regex", regex, pattern } };
}

interface ScannedToken {
  text: string;
  quoted: boolean;
}

/** 若 i 处是 `"`，读到闭合引号，返回内容与结束后下标；否则返回 null */
function readQuoted(query: string, i: number): { text: string; next: number } | null {
  if (query[i] !== '"') return null;
  let j = i + 1;
  let quoted = "";
  while (j < query.length && query[j] !== '"') {
    quoted += query[j];
    j++;
  }
  return { text: quoted, next: j < query.length ? j + 1 : j };
}

/** 按空白切 token，识别 `"…"` 引号段（引号段整体作为一个 token，内部空格不切） */
function scanTokens(query: string): ScannedToken[] {
  const out: ScannedToken[] = [];
  let buf = "";
  let hasBuf = false;
  let i = 0;
  while (i < query.length) {
    const quoted = hasBuf ? null : readQuoted(query, i);
    if (quoted !== null) {
      out.push({ text: quoted.text, quoted: true });
      i = quoted.next;
      continue;
    }
    const ch = query[i];
    if (/\s/.test(ch)) {
      if (hasBuf) {
        out.push({ text: buf, quoted: false });
        buf = "";
        hasBuf = false;
      }
    } else {
      buf += ch;
      hasBuf = true;
    }
    i++;
  }
  if (hasBuf) out.push({ text: buf, quoted: false });
  return out;
}

/** 单个 token → 一个 term 子句；非法语法返回错误字符串 */
function classifyToken(tok: ScannedToken): { ok: true; clause: TermClause } | { ok: false; error: string } {
  if (tok.quoted) return { ok: true, clause: { raw: tok.text, required: false, excluded: false } };
  let s = tok.text;
  let required = false;
  let excluded = false;
  // 独立 `-` / `+` 按普通分隔词处理，不报错也不产生约束，保留 `retry - timeout` 这类两词搜索行为
  if (s === "-" || s === "+") {
    return { ok: true, clause: { raw: s, required: false, excluded: false } };
  }
  if (s.startsWith("+") || s.startsWith("-")) {
    const sigil = s[0];
    required = sigil === "+";
    excluded = sigil === "-";
    s = s.slice(1);
  }
  let field: QueryField | undefined;
  const m = /^(title|body|tag):([\s\S]*)$/.exec(s);
  if (m) {
    if (m[2].length === 0) {
      return { ok: false, error: `Invalid query syntax: "${m[1]}:" must be followed by a term` };
    }
    field = m[1] as QueryField;
    s = m[2];
  }
  return { ok: true, clause: { raw: unescapeSigils(s), field, required, excluded } };
}

/** 把扫描出的 token 逐个分类成子句，并报告是否出现语法符号 */
function collectClauses(
  query: string,
): { ok: true; clauses: TermClause[]; sawSigil: boolean } | { ok: false; error: string } {
  const clauses: TermClause[] = [];
  let sawSigil = false;
  for (const tok of scanTokens(query)) {
    const classified = classifyToken(tok);
    if (!classified.ok) return { ok: false, error: classified.error };
    const clause = classified.clause;
    if (clause.required || clause.excluded || clause.field !== undefined) sawSigil = true;
    clauses.push(clause);
  }
  return { ok: true, clauses, sawSigil };
}

/**
 * 解析 query。返回 `{ok:true,spec}` 或 `{ok:false,error}`（错误文案供 -32602 教学）。
 * 正则模式优先于 term 解析；不含任何语法符号时 `spec.usedSyntax=false`。
 */
export function parseQuerySyntax(query: string): QuerySyntaxResult {
  const trimmed = query.trim();
  const regexResult = tryRegex(trimmed);
  if (regexResult !== null) return regexResult;

  const collected = collectClauses(query);
  if (!collected.ok) return { ok: false, error: collected.error };
  if (collected.clauses.length > 0 && !collected.clauses.some((c) => !c.excluded)) {
    return {
      ok: false,
      error: "Invalid query syntax: every term is excluded; add at least one positive term to search for",
    };
  }
  const usedSyntax = collected.sawSigil || query.includes("\\") || query.includes('"');
  return { ok: true, spec: { mode: "terms", clauses: collected.clauses, usedSyntax } };
}
