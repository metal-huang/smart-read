/**
 * 查询语法解析（DESIGN 20261118 检索增强 §二/§三）。
 *
 * 把 `query` 解析成二选一的规格：
 * - term 模式：按空白切 token，每个 token 可带 `-`（排除）/`+`（必需）前缀与
 *   `title|body|tag:` 字段限定；`\-`/`\+`/`\:` 逃逸，`"…"` 引号内不解析任何 sigil。
 * - 正则模式：整条 query 去空白后形如 `/pattern/flags` 时，只取 pattern/flags 编译成 JS RegExp。
 *
 * `usedSyntax=false` 表示这条 query 不含任何语法符号（无 +/- 前缀、无字段前缀、无反斜杠、无引号）——
 * 调用方据此走**今天的原样切词管线**，保证逐字节一致（DESIGN §七-1 回归钉）。
 *
 * 本模块只负责**解析与护栏**，不依赖文档；正则护栏（长度/嵌套量词/编译）在此完成，
 * 命中即返回人类可读错误供 server 转 -32602。零新增依赖（JS 内置 RegExp）。
 */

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
  /** 是否出现任何语法符号：false = 走原样切词管线（逐字节等同现状） */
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

/** 正则 pattern 的码位上限（DESIGN §三-1） */
const REGEX_PATTERN_MAX_CODEPOINTS = 200;
/** flags 只允许这五个；g/y 被忽略 */
const ALLOWED_FLAGS = "imsugy";

/** 把 token 内的 `\-` `\+` `\:` 还原成字面字符；其余反斜杠原样保留（交由切词器忽略标点） */
function unescapeSigils(s: string): string {
  return s.replace(/\\([-+:])/g, "$1");
}

/** 若 i 处是转义字符或字符类 `[...]`，返回跳过后应到达的下标；否则返回 i 不变 */
function skipEscapeOrClass(pattern: string, i: number): number {
  const ch = pattern[i];
  if (ch === "\\") return i + 2;
  if (ch !== "[") return i;
  let j = i + 1;
  while (j < pattern.length && pattern[j] !== "]") j += pattern[j] === "\\" ? 2 : 1;
  return j + 1;
}

/** 分组的累计状态：本层是否已见量词 / 本层是否含量词或交替（含子组传播） */
interface GroupState {
  hasQuant: boolean;
  hasAlt: boolean;
}

/**
 * 高危结构静态扫描（DESIGN §三-3，2026-11-18 深审后强化）：
 * - **嵌套量词**：外层量词作用在“内部含量词”的分组上即拒。含量词标记沿分组闭合**向父组传播**
 *   （本组直接含量词，或任一子组含量词，都算本组含量词），因此 `((a+))+$`、`(((a+)))+`、`((a+))+` 都能拦。
 * - **量化交替**：量词作用于一个含顶层 `|` 的组即拒（`(a|aa)+$`、`(a|b|ab)+c`、`(a|a)+`、`(a|ab)+c` 等；
 *   保守策略，宁可误杀 `(a|b)+`）。`|` 标记同样向父组传播。
 * 逐字符走，跳过转义字符与字符类 `[...]`（避免 `\+`、`[+*]` 误判）；`(` 后紧跟的 `?` 是分组前缀不是量词。
 * **这是尽力而为的静态检查，不保证拦住所有灾难性回溯写法**（残余风险见 README/IMPL）。
 */
// eslint-disable-next-line complexity -- 高危结构扫描是逐字符状态机（分组栈 + 量词/交替传播），分支多但顺序清晰，拆分会反而看不出跳转关系
function hasDangerousStructure(pattern: string): boolean {
  const stack: GroupState[] = [];
  let hasQuant: boolean = false;
  let hasAlt: boolean = false;
  let i = 0;
  while (i < pattern.length) {
    const skipped = skipEscapeOrClass(pattern, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = pattern[i];
    if (ch === "(") {
      stack.push({ hasQuant, hasAlt });
      hasQuant = false;
      hasAlt = false;
      if (pattern[i + 1] === "?") i++; // 跳过 `(?:` / `(?=` / `(?<` 的分组前缀问号
    } else if (ch === ")") {
      const groupHasQuant: boolean = hasQuant;
      const groupHasAlt: boolean = hasAlt;
      const parent = stack.pop() ?? { hasQuant: false, hasAlt: false };
      // 组闭合后紧跟量词，且组内含（直接或传播的）量词或交替 ⇒ 有灾难性回溯风险
      if ((groupHasQuant || groupHasAlt) && isQuantifierAt(pattern, i + 1)) return true;
      // 向父组传播：子组内的量词/交替也算父组“含量词/交替”
      hasQuant = parent.hasQuant || groupHasQuant;
      hasAlt = parent.hasAlt || groupHasAlt;
    } else if (ch === "|") {
      hasAlt = true;
    } else if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      hasQuant = true;
    }
    i++;
  }
  return false;
}

/** 跳过空白后，下标处是否是一个量词起始字符（* + {） */
function isQuantifierAt(pattern: string, from: number): boolean {
  let j = from;
  while (j < pattern.length && /\s/.test(pattern[j])) j++;
  const c = pattern[j];
  return c === "*" || c === "+" || c === "{";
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
  const cpLength = Array.from(pattern).length;
  if (cpLength > REGEX_PATTERN_MAX_CODEPOINTS) {
    return {
      ok: false,
      error: `Regular expression pattern is ${cpLength} code points; the limit is ${REGEX_PATTERN_MAX_CODEPOINTS}. Simplify the pattern and retry`,
    };
  }
  if (hasDangerousStructure(pattern)) {
    return {
      ok: false,
      error:
        "Regular expression looks prone to catastrophic backtracking (nested quantifier such as (a+)+, or a quantified alternation such as (a|aa)+); simplify the pattern and retry",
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
  // 独立 `-` / `+`（长度 1、后面无内容）按普通分隔词处理，不报错也不产生约束——
  // 保持旧版 `retry - timeout` 的两词搜索行为（2026-11-18 深审 P2-2）。
  if ((s === "-" || s === "+") && s.length === 1) {
    return { ok: true, clause: { raw: s, required: false, excluded: false } };
  }
  if (s.startsWith("+") || s.startsWith("-")) {
    const sigil = s[0];
    const rest = s.slice(1);
    if (rest.length === 0) {
      return {
        ok: false,
        error: `Invalid query syntax: "${sigil}" must be followed by a term (for example "${sigil}word" or "${sigil}title:word")`,
      };
    }
    required = sigil === "+";
    excluded = sigil === "-";
    s = rest;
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
