/**
 * CLI 旗标与 MCP 入参名的单一映射表（参数契约真源仍在 server.ts 的 zod schema）。
 * `src/cli/args.ts` 从此表派生正向/反向映射表，`tests/integration/cli-mcp-parity.test.ts`
 * 对 `tools/list` 交叉核对，防止新增入参只改了一处。
 * 注：仅面向 MCP 的 `frontmatter_raw` / `include_hints` 不进入 CLI 旗标表（CLI 只输出纯文本）。
 */
export const CLI_PARAM_SPECS = {
  line: { mcp: "section_line", flag: "--line" },
  search: { mcp: "query", flag: "--search" },
  depth: { mcp: "depth", flag: "--depth" },
  contentOffset: { mcp: "content_offset", flag: "--content-offset" },
  startFromLine: { mcp: "start_from_line", flag: "--start-from-line" },
  context: { mcp: "context", flag: "--context" },
  limit: { mcp: "limit", flag: "--limit" },
  caseSensitive: { mcp: "case_sensitive", flag: "--case-sensitive" },
  outlineFromLine: { mcp: "outline_from_line", flag: "--outline-from-line" },
  docVersion: { mcp: "doc_version", flag: "--doc-version" },
  rank: { mcp: "rank", flag: "--rank" },
} as const;

export type CliParamKey = keyof typeof CLI_PARAM_SPECS;

/** 用 Map 而非对象字面量，屏蔽 `--__proto__` / `--constructor` 等原型链键。 */
export const FLAG_TO_PARAM = new Map<string, CliParamKey>(
  Object.entries(CLI_PARAM_SPECS).map(([key, spec]) => [spec.flag, key as CliParamKey]),
);

/** 反向表只服务报错文案：错误里印用户真实输入的旗标。 */
export const PARAM_TO_FLAG = Object.fromEntries(
  Object.entries(CLI_PARAM_SPECS).map(([key, spec]) => [key, spec.flag]),
) as Record<CliParamKey, string>;
