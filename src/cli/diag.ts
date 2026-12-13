/**
 * CLI stderr 诊断本地化（把核心层面向 MCP 的工具名与入参名改写成终端可直接照抄的 CLI 语法）。
 *
 * 只作用于 CLI stderr 诊断文本，不碰 stdout（stdout 与 MCP payload 逐字节一致），
 * 也不改核心层对 MCP 客户端返回的原始英文 error / notices。
 *
 * 安全边界（2026-12-13 对抗审查返修）：
 * - 调用表达式 `smart_read_section(...)` 按平衡括号 + 引号感知扫描，避免 `path="/tmp/foo(1).md"` 截断残片；
 * - 引号内字面量（`"..."` / `'...'`）与含路径分隔符的路径 token（如 `/tmp/smart_read_section.md`）
 *   一律原样保护，永不误改用户路径、章节标题或查询词。
 */

/** 给定开头引号下标 `start`，返回配对闭合引号的下标（跳反斜杠转义）；未闭合返回末尾下标 */
function skipQuotedLiteral(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
    } else if (text[i] === quote) {
      return i;
    }
  }
  return text.length - 1;
}

/** 从 `openIdx` 的 `(` 开始按平衡括号扫描，跳过引号内括号；未闭合返回 -1 */
function findBalancedParenEnd(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipQuotedLiteral(text, i);
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 仅保留参数串中引号之外的片段，避免误读路径或标题里的同名子串 */
function stripQuotedLiterals(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipQuotedLiteral(text, i);
      out += " ";
    } else {
      out += ch;
    }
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
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipQuotedLiteral(text, i);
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
    .replace(/\bdepth=(\d+)/g, "--depth $1")
    .replace(/\bsection_line\b/g, "--line")
    .replace(/\bstart_from_line\b/g, "--start-from-line")
    .replace(/\bcontent_offset\b/g, "--content-offset")
    .replace(/\boutline_from_line\b/g, "--outline-from-line")
    .replace(/\bdoc_version\b/g, "--doc-version")
    .replace(/\bfrontmatter_raw\b/g, "--frontmatter-raw")
    .replace(/\bcase_sensitive\b/g, "--case-sensitive")
    .replace(/\binclude_hints\b/g, "--include-hints");
}

/** 匹配需原样保护的片段：双/单引号字面量，或含 `/` / `\` 的文件路径 token */
const PROTECTED_SPAN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'()]*[/\\][^\s"']*/g;

/** 将 MCP 诊断句中的工具名与 snake_case 入参名翻译为 CLI 等价表达，同时保护路径与引号原文 */
export function adaptDiagForCli(message: string): string {
  const withCallsRewritten = replaceBalancedSectionCalls(message);
  let out = "";
  let lastIdx = 0;
  for (const match of withCallsRewritten.matchAll(PROTECTED_SPAN)) {
    const start = match.index;
    if (start > lastIdx) {
      out += rewriteUnprotectedProse(withCallsRewritten.slice(lastIdx, start));
    }
    out += match[0];
    lastIdx = start + match[0].length;
  }
  if (lastIdx < withCallsRewritten.length) {
    out += rewriteUnprotectedProse(withCallsRewritten.slice(lastIdx));
  }
  return out;
}
