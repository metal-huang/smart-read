/**
 * CLI 参数解析（DESIGN 20261114_配套CLI与MCP能力对齐 §5.5：手写，不引 commander / yargs 等运行时依赖）。
 *
 * 动作三选一，由参数形态决定：
 * - 无动作参数 ⇒ 文档地图（对齐 `smart_read_outline`）
 * - 位置参数标题 或 `--line` ⇒ 读该节（对齐 `smart_read_section`）
 * - `--search` ⇒ 搜索（对齐 `smart_read_search`）
 *
 * 参数名与 MCP 入参对齐：`--line` 是 `section_line` 的 CLI 形态、`--search` 是 `query` 的 CLI 形态，
 * `--depth` / `--content-offset` / `--start-from-line` / `--context` / `--limit` 与入参同名同义。
 *
 * 校验口径与 MCP 的 zod strict 一致（DESIGN §5.2：两边参数语义不漂移）：
 * - 未知旗标、重复旗标、不属于当前动作的旗标一律拒——静默忽略或取最后一个是最典型的手滑来源；
 * - 数值范围照 server.ts 的 zod：`depth` 0–6、`section_line`/`start_from_line` ≥1、`content_offset`/`context` ≥0、`limit` ≥1；
 * - `context` 与 `limit` 的**上界不在这里判**：MCP 对它们是钳制（searchMaxContext / searchMaxHits），
 *   不是报错。在这里设上限就等于把服务端的"只能往下调"语义抄成第二份阈值。
 * - `heading` / `query` 的码位上限照 CONFIG（与 zod 同源常量），超限按用法错误拒——CLI 直接调 handler，
 *   绕过 zod，不补这一层就会让 MCP 会拒的输入在 CLI 上静默走进业务逻辑。
 */
import { CONFIG } from "../config.js";

/** 用法说明：只列真实支持的形态（DESIGN §7 不做 `--version` 之外的元命令） */
export const USAGE = [
  "usage: smart-read <file.md> [heading] [--line N] [--search QUERY] [-o PATH]",
  "                  [--depth N] [--content-offset N] [--start-from-line N]",
  "                  [--context N] [--limit N]",
].join("\n");

/** 三个动作，与 MCP 三工具一一对应 */
type Action = "outline" | "section" | "search";

/**
 * 解析后的选项。判别联合让下游按 action 收窄，不必到处写 `?? 默认值`——
 * 那种写法会把"解析层漏填"与"用户真给了空值"混成一件事。
 */
export type CliOptions =
  | { action: "outline"; path: string; outputPath?: string }
  | {
      action: "section";
      path: string;
      heading?: string;
      sectionLine?: number;
      depth?: number;
      contentOffset?: number;
      startFromLine?: number;
      outputPath?: string;
    }
  | { action: "search"; path: string; query: string; limit?: number; context?: number; outputPath?: string };

export type ParseResult = { ok: true; options: CliOptions } | { ok: false; message: string };

/** 旗标 → 内部键。`-o` 是唯一短旗标（契约只给这一个），其余全用长形态 */
type FlagKey = "line" | "search" | "depth" | "contentOffset" | "startFromLine" | "context" | "limit" | "output";

const FLAG_TO_KEY: Record<string, FlagKey> = {
  "--line": "line",
  "--search": "search",
  "--depth": "depth",
  "--content-offset": "contentOffset",
  "--start-from-line": "startFromLine",
  "--context": "context",
  "--limit": "limit",
  "-o": "output",
};

/** 反向表只服务报错文案：错误里必须印用户真打出来的那个旗标，不是内部键 */
const KEY_TO_FLAG: Record<FlagKey, string> = {
  line: "--line",
  search: "--search",
  depth: "--depth",
  contentOffset: "--content-offset",
  startFromLine: "--start-from-line",
  context: "--context",
  limit: "--limit",
  output: "-o",
};

type RawFlags = Partial<Record<FlagKey, string>>;

/**
 * 严格十进制整数：只认可选负号 + 数字。挡住 `Number()` 的宽松面——
 * `0x10`、` 12 `、`1e3`、`+5` 都会静默变成合法整数，而它们显然是手滑。
 */
export function parseIntStrict(raw: string): number | null {
  const start = raw.startsWith("-") ? 1 : 0;
  if (raw.length === start) return null;
  for (let i = start; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** 码位数（按 Unicode 码位，不数 UTF-16 码元）——与 zod 侧 `for (const c of s)` 的计数同口径 */
function codepoints(text: string): number {
  let n = 0;
  for (const _ of text) {
    void _;
    n++;
  }
  return n;
}

/** 数值旗标的取值范围：下限与上限都照 server.ts 的 zod（见文件头注释） */
interface NumericSpec {
  key: FlagKey;
  min: number;
  max?: number;
}

const NUMERIC_SPECS: readonly NumericSpec[] = [
  { key: "line", min: 1 },
  { key: "depth", min: 0, max: 6 },
  { key: "contentOffset", min: 0 },
  { key: "startFromLine", min: 1 },
  { key: "context", min: 0 },
  { key: "limit", min: 1 },
];

/** 扫描阶段产物：位置参数与原始旗标值都还是字符串，转换与合法性判定留给下一步 */
type ScanResult = { positionals: string[]; flags: RawFlags } | { error: string };

function scanArgv(argv: string[]): ScanResult {
  const positionals: string[] = [];
  const flags: RawFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const key = FLAG_TO_KEY[token];
    if (key === undefined) {
      // 裸 "-" 不是旗标（没有 stdin 支持），当成普通位置参数交给下游报"文件不存在"
      if (token.startsWith("-") && token !== "-") return { error: `unknown option: ${token}` };
      positionals.push(token);
      continue;
    }
    if (flags[key] !== undefined) return { error: `duplicate option: ${token}` };
    const value = argv[i + 1];
    if (value === undefined) return { error: `${token} requires a value` };
    flags[key] = value;
    i++;
  }
  return { positionals, flags };
}

/** 数值旗标逐个转换；第一条不合法即返回，错误文案点名用户打的旗标与允许范围 */
function readNumbers(
  flags: RawFlags,
): { ok: true; values: Partial<Record<FlagKey, number>> } | { ok: false; message: string } {
  const values: Partial<Record<FlagKey, number>> = {};
  for (const spec of NUMERIC_SPECS) {
    const raw = flags[spec.key];
    if (raw === undefined) continue;
    const flag = KEY_TO_FLAG[spec.key];
    const parsed = parseIntStrict(raw);
    if (parsed === null) return { ok: false, message: `${flag} must be an integer; received ${JSON.stringify(raw)}` };
    const range = spec.max === undefined ? `at least ${spec.min}` : `between ${spec.min} and ${spec.max}`;
    if (parsed < spec.min || (spec.max !== undefined && parsed > spec.max)) {
      return { ok: false, message: `${flag} must be ${range}; received ${parsed}` };
    }
    values[spec.key] = parsed;
  }
  return { ok: true, values };
}

/** 每个动作认哪些旗标（`-o` 三者都认，故不在此列） */
const ALLOWED_FLAGS: Record<Action, readonly FlagKey[]> = {
  outline: [],
  section: ["line", "depth", "contentOffset", "startFromLine"],
  search: ["search", "context", "limit"],
};

/** 第一个不属于本动作的旗标（报错用）；全属本动作时返回 undefined */
function strayFlag(action: Action, flags: RawFlags): FlagKey | undefined {
  const allowed = ALLOWED_FLAGS[action];
  return (Object.keys(flags) as FlagKey[]).find((key) => key !== "output" && !allowed.includes(key));
}

function buildSection(
  path: string,
  heading: string | undefined,
  values: Partial<Record<FlagKey, number>>,
  outputPath: string | undefined,
): ParseResult {
  // 空标题在 MCP 是 zod -32602（"heading must not be empty"），这里同档
  if (heading === "") return { ok: false, message: "heading must not be empty; pass the title text or use --line" };
  if (heading !== undefined && codepoints(heading) > CONFIG.headingMaxChars) {
    return {
      ok: false,
      message: `heading must contain at most ${CONFIG.headingMaxChars} Unicode codepoints; use the outline's truncated display form or --line`,
    };
  }
  const options: CliOptions = { action: "section", path };
  if (heading !== undefined) options.heading = heading;
  if (values.line !== undefined) options.sectionLine = values.line;
  if (values.depth !== undefined) options.depth = values.depth;
  if (values.contentOffset !== undefined) options.contentOffset = values.contentOffset;
  if (values.startFromLine !== undefined) options.startFromLine = values.startFromLine;
  if (outputPath !== undefined) options.outputPath = outputPath;
  return { ok: true, options };
}

function buildSearch(
  path: string,
  flags: RawFlags,
  values: Partial<Record<FlagKey, number>>,
  outputPath: string | undefined,
): ParseResult {
  const query = flags.search;
  if (query === undefined || query === "") return { ok: false, message: "--search requires a non-empty query" };
  if (codepoints(query) > CONFIG.searchQueryMaxChars) {
    return { ok: false, message: `--search must contain at most ${CONFIG.searchQueryMaxChars} Unicode codepoints` };
  }
  const options: CliOptions = { action: "search", path, query };
  if (values.limit !== undefined) options.limit = values.limit;
  if (values.context !== undefined) options.context = values.context;
  if (outputPath !== undefined) options.outputPath = outputPath;
  return { ok: true, options };
}

/** 位置参数校验：0 个与 3 个以上都是用法错误，2 个是"路径 + 标题" */
function readPositionals(
  positionals: string[],
): { ok: true; path: string; heading?: string } | { ok: false; message: string } {
  if (positionals.length === 0) return { ok: false, message: "missing <file.md>" };
  if (positionals.length > 2) {
    return { ok: false, message: `unexpected extra positional argument: ${positionals[2]}` };
  }
  return { ok: true, path: positionals[0], heading: positionals[1] };
}

/**
 * 动作判定：`--search` 优先，其次"位置标题或 --line"，都没有才是 outline。
 * 顺序有意义——`--depth` 单独出现时动作是 outline，它就成了多余旗标而不是参数缺失。
 */
function pickAction(flags: RawFlags, heading: string | undefined, line: number | undefined): Action {
  if (flags.search !== undefined) return "search";
  if (heading !== undefined || line !== undefined) return "section";
  return "outline";
}

/** 组装。校验顺序：位置参数 → 数值 → 动作 → 旗标归属 → 动作专属约束 */
function buildOptions(positionals: string[], flags: RawFlags): ParseResult {
  const positional = readPositionals(positionals);
  if (!positional.ok) return positional;
  const { path, heading } = positional;

  const numbers = readNumbers(flags);
  if (!numbers.ok) return numbers;
  const { values } = numbers;

  const action = pickAction(flags, heading, values.line);
  const stray = strayFlag(action, flags);
  if (stray !== undefined)
    return { ok: false, message: `${KEY_TO_FLAG[stray]} does not apply to the ${action} action` };
  if (action === "search" && heading !== undefined) {
    return { ok: false, message: "a positional heading does not apply to the search action; use --search QUERY" };
  }
  if (action === "search") return buildSearch(path, flags, values, flags.output);
  if (action === "section") return buildSection(path, heading, values, flags.output);
  return {
    ok: true,
    options: flags.output === undefined ? { action, path } : { action, path, outputPath: flags.output },
  };
}

export function parseArgs(argv: string[]): ParseResult {
  const scanned = scanArgv(argv);
  if ("error" in scanned) return { ok: false, message: scanned.error };
  return buildOptions(scanned.positionals, scanned.flags);
}
