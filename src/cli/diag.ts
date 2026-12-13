/**
 * CLI stderr 诊断本地化（把核心层面向 MCP 的工具名与入参名改写成终端可直接照抄的 CLI 语法）。
 *
 * 只作用于 CLI stderr 诊断文本，不碰 stdout（stdout 与 MCP payload 逐字节一致），
 * 也不改核心层对 MCP 客户端返回的原始英文 error / notices。
 */

/** 把 `smart_read_section(section_line=1, depth=1, ...)` 改写为 `smart-read <file> --line 1 --depth 1` */
function rewriteSectionCall(rawArgs: string): string {
  const parts = ["smart-read <file>"];
  const line = /\bsection_line=(\d+)/.exec(rawArgs)?.[1];
  if (line !== undefined) parts.push(`--line ${line}`);
  const depth = /\bdepth=(\d+)/.exec(rawArgs)?.[1];
  if (depth !== undefined) parts.push(`--depth ${depth}`);
  const offset = /\bcontent_offset=(\d+)/.exec(rawArgs)?.[1];
  if (offset !== undefined) parts.push(`--content-offset ${offset}`);
  const startFrom = /\bstart_from_line=(\d+)/.exec(rawArgs)?.[1];
  if (startFrom !== undefined) parts.push(`--start-from-line ${startFrom}`);
  return parts.join(" ");
}

/** 将 MCP 诊断句中的工具名与 snake_case 入参名翻译为 CLI 等价表达 */
export function adaptDiagForCli(message: string): string {
  return message
    .replace(/\bsmart_read_section\(([^)]*)\)/g, (_, args: string) => rewriteSectionCall(args))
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
