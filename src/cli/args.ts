/**
 * CLI 参数解析（DESIGN 20261114_配套CLI与MCP能力对齐 §5.5：手写，不引 commander / yargs 等运行时依赖）。
 *
 * 动作三选一，由参数形态决定：
 * - 无动作参数 ⇒ 文档地图（对齐 `smart_read_outline`）
 * - 位置参数标题 或 `--line` ⇒ 读该节（对齐 `smart_read_section`）
 * - `--search` ⇒ 搜索（对齐 `smart_read_search`）
 *
 * 参数名与 MCP 入参对齐：`--line` 是 `section_line` 的 CLI 形态、`--search` 是 `query` 的 CLI 形态，
 * `--depth` / `--content-offset` / `--start-from-line` / `--context` / `--limit` /
 * `--outline-from-line` / `--doc-version` 与入参同名同义；`--case-sensitive` 是布尔开关，
 * 对应 MCP 的 `case_sensitive`（出现即为 true，缺省 false＝原行为）。
 * `--frontmatter-raw` 同样是布尔开关，对应 MCP 的 `frontmatter_raw`（出现即 true，缺省 false＝只给 fields）。
 * `--include-hints` 是布尔开关，对应 MCP 的 `include_hints`（出现即 true，缺省 false＝不附教学样例）。
 * `--rank <bm25|structure>` 是取值旗标，对应 MCP 的 `rank`（只认枚举两值，缺省 bm25）。
 *
 * 校验口径与 MCP 的 zod strict 一致（DESIGN §5.2：两边参数语义不漂移）：
 * - 未知旗标、重复旗标、不属于当前动作的旗标一律拒——静默忽略或取最后一个是最典型的手滑来源；
 * - 数值范围照 server.ts 的 zod：`depth` 0–6、`section_line`/`start_from_line`/`outline_from_line` ≥1、
 *   `content_offset`/`context` ≥0、`limit` ≥1；
 * - `context` 与 `limit` 的**上界不在这里判**：MCP 对它们是钳制（searchMaxContext / searchMaxHits），
 *   不是报错。在这里设上限就等于把服务端的"只能往下调"语义抄成第二份阈值。
 * - `heading` / `query` 的码位上限照 CONFIG（与 zod 同源常量），超限按用法错误拒——CLI 直接调 handler，
 *   绕过 zod，不补这一层就会让 MCP 会拒的输入在 CLI 上静默走进业务逻辑。
 *
 * ## 取值形态与边界（2026-11-14 审查返修）
 *
 * 支持两种写法：`--flag value` 与 `--flag=value`。后者是**逃生门**：值本身以 `-` 开头时
 * （如 `--search=-foo`）只有它能把值和旗标区分开。`--flag value` 形态下若下一个 token
 * 是已知旗标，按"缺值"拒绝——`--search --depth 1` 否则会把字面量 `--depth` 当成查询词。
 *
 * ## 无 `-o`（2026-11-16 用户拍板）
 *
 * CLI 只往 stdout 输出，不写任何文件。要存文件由调用方的 shell 重定向完成
 * （`smart-read doc.md "Setup" > out.md`）。原 `-o` 已整体删除，现在传 `-o` 走未知旗标 ⇒ 退出 2。
 */
import { CONFIG } from "../config.js";

/** 用法说明：只列真实支持的形态（含 --help / --version 两个只读元旗标） */
export const USAGE = [
  "usage: smart-read <file.md> [heading] [--line N] [--search QUERY]",
  "                  [--depth N] [--content-offset N] [--start-from-line N]",
  "                  [--context N] [--limit N] [--case-sensitive] [--rank bm25|structure]",
  "                  [--outline-from-line N --doc-version STAMP] [--frontmatter-raw] [--include-hints]",
  "       smart-read serve    # start MCP server over stdio",
  "       smart-read --version | --help",
].join("\n");

/** 三个动作，与 MCP 三工具一一对应 */
type Action = "outline" | "section" | "search";

/**
 * 解析后的选项。判别联合让下游按 action 收窄，不必到处写 `?? 默认值`——
 * 那种写法会把"解析层漏填"与"用户真给了空值"混成一件事。
 */
export type CliOptions =
  | {
      action: "outline";
      path: string;
      outlineFromLine?: number;
      docVersion?: string;
      frontmatterRaw?: boolean;
      includeHints?: boolean;
    }
  | {
      action: "section";
      path: string;
      heading?: string;
      sectionLine?: number;
      depth?: number;
      contentOffset?: number;
      startFromLine?: number;
    }
  | {
      action: "search";
      path: string;
      query: string;
      limit?: number;
      context?: number;
      caseSensitive?: boolean;
      rank?: "bm25" | "structure";
    };

export type ParseResult = { ok: true; options: CliOptions } | { ok: false; message: string };

/** 旗标 → 内部键。全部是长形态（`-o` 短旗标已于 2026-11-16 随写文件能力一并移除） */
type FlagKey =
  | "line"
  | "search"
  | "depth"
  | "contentOffset"
  | "startFromLine"
  | "context"
  | "limit"
  | "caseSensitive"
  | "outlineFromLine"
  | "docVersion"
  | "frontmatterRaw"
  | "includeHints"
  | "rank";

/**
 * 用 Map 而不是对象字面量：对象字面量会沿原型链命中 `--__proto__`、`--constructor`、`--toString`
 * 这类键，把非法旗标当成真旗标放过去（2026-11-14 审查返修）。Map 只认自己有的键。
 */
const FLAG_TO_KEY = new Map<string, FlagKey>([
  ["--line", "line"],
  ["--search", "search"],
  ["--depth", "depth"],
  ["--content-offset", "contentOffset"],
  ["--start-from-line", "startFromLine"],
  ["--context", "context"],
  ["--limit", "limit"],
  ["--case-sensitive", "caseSensitive"],
  ["--rank", "rank"],
  ["--outline-from-line", "outlineFromLine"],
  ["--doc-version", "docVersion"],
  ["--frontmatter-raw", "frontmatterRaw"],
  ["--include-hints", "includeHints"],
]);

/** 反向表只服务报错文案：错误里必须印用户真打出来的那个旗标，不是内部键 */
const KEY_TO_FLAG: Record<FlagKey, string> = {
  line: "--line",
  search: "--search",
  depth: "--depth",
  contentOffset: "--content-offset",
  startFromLine: "--start-from-line",
  context: "--context",
  limit: "--limit",
  caseSensitive: "--case-sensitive",
  rank: "--rank",
  outlineFromLine: "--outline-from-line",
  docVersion: "--doc-version",
  frontmatterRaw: "--frontmatter-raw",
  includeHints: "--include-hints",
};

/** 取值是字符串的旗标（其余都是数值旗标）——用于决定"下一个 token 以 - 开头"时的处置 */
const STRING_FLAGS: ReadonlySet<FlagKey> = new Set<FlagKey>(["search", "docVersion", "rank"]);

/**
 * 布尔开关（2026-11-16 `--case-sensitive`）：**出现即 true，不消费后面的 token**。
 * 支持 `--flag` 与 `--flag=true/false` 两种写法；裸 `--flag` 等价 true。
 */
const BOOLEAN_FLAGS: ReadonlySet<FlagKey> = new Set<FlagKey>(["caseSensitive", "frontmatterRaw", "includeHints"]);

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
  { key: "outlineFromLine", min: 1 },
];

/** 扫描阶段产物：位置参数与原始旗标值都还是字符串，转换与合法性判定留给下一步 */
type ScanResult = { positionals: string[]; flags: RawFlags } | { error: string };

/** 缺值时的统一文案：点名下一个 token 是旗标，并给出 `=` 逃生门 */
const missingValue = (flag: string, next: string): string =>
  `${flag} requires a value (the next token is the option ${next}); write ${flag}=<value> if the value really starts with "-"`;

/**
 * 从 `--flag=value` 形态拆出旗标与值。返回 null 表示本 token 不是 `=` 形态。
 * 只认第一个 `=`：值里允许再出现 `=`（如路径）。
 */
function splitEquals(token: string): { flag: string; value: string } | null {
  if (!token.startsWith("-")) return null;
  const at = token.indexOf("=");
  if (at <= 0) return null;
  return { flag: token.slice(0, at), value: token.slice(at + 1) };
}

/** 取旗标的值：`=` 形态已在调用方处理，这里只管 `--flag value` 形态的边界 */
function takeValue(
  flag: string,
  key: FlagKey,
  argv: string[],
  index: number,
): { ok: true; value: string; next: number } | { ok: false; error: string } {
  const value = argv[index + 1];
  if (value === undefined) return { ok: false, error: `${flag} requires a value` };
  if (FLAG_TO_KEY.has(value)) return { ok: false, error: missingValue(flag, value) };
  // 字符串旗标的下一个 token 以 "-" 开头几乎一定是漏了值（`--search --depth` 会把旗标当查询词）。
  // 数值旗标放行，让 `--content-offset -1` 走到范围检查、报"必须至少 0"而不是误报缺值。
  if (value !== "-" && value.startsWith("-") && STRING_FLAGS.has(key)) {
    return { ok: false, error: missingValue(flag, value) };
  }
  return { ok: true, value, next: index + 1 };
}

/** `--flag=value` 形态的登记；旗标未知或重复时返回错误 */
function recordEqualsFlag(flag: string, value: string, flags: RawFlags): { ok: true } | { ok: false; error: string } {
  const key = FLAG_TO_KEY.get(flag);
  if (key === undefined) return { ok: false, error: `unknown option: ${flag}` };
  if (flags[key] !== undefined) return { ok: false, error: `duplicate option: ${flag}` };
  flags[key] = value;
  return { ok: true };
}

/** 布尔旗标的登记：值只认 true/false（裸 `--flag` 由调用方以 "true" 传入）；重复报错 */
function recordBooleanFlag(flag: string, value: string, flags: RawFlags): { ok: true } | { ok: false; error: string } {
  const key = FLAG_TO_KEY.get(flag);
  if (key === undefined) return { ok: false, error: `unknown option: ${flag}` };
  if (flags[key] !== undefined) return { ok: false, error: `duplicate option: ${flag}` };
  if (value !== "true" && value !== "false") {
    return {
      ok: false,
      error: `${flag} is a boolean flag; write ${flag} (or ${flag}=true/false), received ${JSON.stringify(value)}`,
    };
  }
  flags[key] = value;
  return { ok: true };
}

/** `--flag value` 形态的登记；缺值、重复、值是旗标时返回错误 */
function recordSeparateFlag(
  flag: string,
  key: FlagKey,
  source: { argv: string[]; index: number },
  flags: RawFlags,
): { ok: true; next: number } | { ok: false; error: string } {
  if (flags[key] !== undefined) return { ok: false, error: `duplicate option: ${flag}` };
  const taken = takeValue(flag, key, source.argv, source.index);
  if (!taken.ok) return taken;
  flags[key] = taken.value;
  return { ok: true, next: taken.next };
}

/** `--flag=value` 形态的登记入口（抽出 scanArgv 的分支，压 scanArgv 复杂度）：布尔旗标走布尔登记，其余走普通登记 */
function applyEqualsFlag(
  eq: { flag: string; value: string },
  flags: RawFlags,
): { ok: true } | { ok: false; error: string } {
  const key = FLAG_TO_KEY.get(eq.flag);
  return key !== undefined && BOOLEAN_FLAGS.has(key)
    ? recordBooleanFlag(eq.flag, eq.value, flags)
    : recordEqualsFlag(eq.flag, eq.value, flags);
}

/** `--flag value` 形态的登记入口：布尔旗标不消费值（出现即 true），其余走普通取值登记 */
function applySeparateFlag(
  token: string,
  key: FlagKey,
  source: { argv: string[]; index: number },
  flags: RawFlags,
): { ok: true; next: number } | { ok: false; error: string } {
  if (BOOLEAN_FLAGS.has(key)) {
    const recorded = recordBooleanFlag(token, "true", flags);
    return recorded.ok ? { ok: true, next: source.index } : recorded;
  }
  return recordSeparateFlag(token, key, source, flags);
}

function scanArgv(argv: string[]): ScanResult {
  const positionals: string[] = [];
  const flags: RawFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    const eq = splitEquals(token);
    if (eq !== null) {
      const recorded = applyEqualsFlag(eq, flags);
      if (!recorded.ok) return { error: recorded.error };
      continue;
    }

    const key = FLAG_TO_KEY.get(token);
    if (key === undefined) {
      // 裸 "-" 不是旗标（没有 stdin 支持），当成普通位置参数交给下游报"文件不存在"
      if (token.startsWith("-") && token !== "-") return { error: `unknown option: ${token}` };
      positionals.push(token);
      continue;
    }
    const recorded = applySeparateFlag(token, key, { argv, index: i }, flags);
    if (!recorded.ok) return { error: recorded.error };
    i = recorded.next;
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

/** 每个动作认哪些旗标（三动作各一份白名单，跨动作的旗标按多余旗标拒） */
const ALLOWED_FLAGS: Record<Action, readonly FlagKey[]> = {
  outline: ["outlineFromLine", "docVersion", "frontmatterRaw", "includeHints"],
  section: ["line", "depth", "contentOffset", "startFromLine"],
  search: ["search", "context", "limit", "caseSensitive", "rank"],
};

/** 第一个不属于本动作的旗标（报错用）；全属本动作时返回 undefined */
function strayFlag(action: Action, flags: RawFlags): FlagKey | undefined {
  const allowed = ALLOWED_FLAGS[action];
  return (Object.keys(flags) as FlagKey[]).find((key) => !allowed.includes(key));
}

/**
 * outline 续读的成对约束（2026-11-14 审查返修 P2-B）：与 MCP 的 zod refine 等价。
 *
 * MCP 的 outline schema 对 `outline_from_line` 挂了 refine——续读必须同时给 `doc_version`，
 * 缺了走 -32602（用法错误）。CLI 直调 handler 绕过 zod，于是同样的输入会落进 router 的
 * 「戳不符」分支，被当成**业务失败**（退出码 1），文案还说"戳与当前版本不符"——
 * 但调用方根本没给戳，那句话是错的归因。
 *
 * 判据只有一条：给了游标就必须给戳。不复制路由逻辑，只补 zod 那一层的等价校验。
 */
function checkOutlineContinuation(
  values: Partial<Record<FlagKey, number>>,
  docVersion: string | undefined,
): ParseResult | undefined {
  if (values.outlineFromLine === undefined || docVersion !== undefined) return undefined;
  return {
    ok: false,
    message:
      "--outline-from-line requires --doc-version: an outline continuation must carry the stamp from the previous window (copy it verbatim), or the two windows could be torn across file versions",
  };
}

/**
 * 空版本戳按用法错误拒（2026-11-16 跨模型审查 P1）：与 MCP 的 `z.string().min(1)` 等价。
 *
 * MCP 对空串 `doc_version` 一律 -32602（教学消息 "doc_version must not be empty"），
 * **与是否续读无关**。CLI 只判 `undefined` 时两种形态都错：
 * - 不续读：`--doc-version=` 静默成功（退出 0），MCP 会拒；
 * - 续读：`--outline-from-line 2 --doc-version=` 落进 router 的戳比对，
 *   误报"戳与当前版本不符"（退出 1）——把"没给戳"说成"戳错了"。
 */
function checkDocVersionNonEmpty(flags: RawFlags): ParseResult | undefined {
  if (flags.docVersion === undefined || flags.docVersion !== "") return undefined;
  return {
    ok: false,
    message:
      "--doc-version must not be empty: pass the real stamp from the previous response verbatim, or omit the option entirely",
  };
}

function buildOutline(path: string, values: Partial<Record<FlagKey, number>>, flags: RawFlags): ParseResult {
  const emptyStamp = checkDocVersionNonEmpty(flags);
  if (emptyStamp !== undefined) return emptyStamp;
  const docVersion = flags.docVersion;
  const invalid = checkOutlineContinuation(values, docVersion);
  if (invalid !== undefined) return invalid;
  const options: CliOptions = { action: "outline", path };
  if (values.outlineFromLine !== undefined) options.outlineFromLine = values.outlineFromLine;
  if (docVersion !== undefined) options.docVersion = docVersion;
  // recordBooleanFlag 已把值收敛为 "true"/"false"；缺省不写字段＝false（MCP 侧默认 false）
  if (flags.frontmatterRaw !== undefined) options.frontmatterRaw = flags.frontmatterRaw === "true";
  if (flags.includeHints !== undefined) options.includeHints = flags.includeHints === "true";
  return { ok: true, options };
}

function buildSection(
  path: string,
  heading: string | undefined,
  values: Partial<Record<FlagKey, number>>,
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
  return { ok: true, options };
}

/**
 * `--rank` 的取值校验（2026-11-18 对齐 MCP 的 `z.enum(["bm25","structure"])` 严格枚举）：
 * 只允许 `bm25` / `structure`，其余按用法错误拒。错误文案印用户真打出来的旗标。
 *
 * CLI 直调 handler 绕过 zod，不补这层就会让 MCP 会 -32602 拒绝的非法 rank 静默走进业务逻辑。
 */
function readRank(flags: RawFlags): ParseResult | undefined {
  const raw = flags.rank;
  if (raw === undefined || raw === "bm25" || raw === "structure") return undefined;
  return { ok: false, message: `--rank must be one of bm25, structure; received ${JSON.stringify(raw)}` };
}

function buildSearch(path: string, flags: RawFlags, values: Partial<Record<FlagKey, number>>): ParseResult {
  const query = flags.search;
  if (query === undefined || query === "") return { ok: false, message: "--search requires a non-empty query" };
  if (codepoints(query) > CONFIG.searchQueryMaxChars) {
    return { ok: false, message: `--search must contain at most ${CONFIG.searchQueryMaxChars} Unicode codepoints` };
  }
  const badRank = readRank(flags);
  if (badRank !== undefined) return badRank;
  const options: CliOptions = { action: "search", path, query };
  if (values.limit !== undefined) options.limit = values.limit;
  if (values.context !== undefined) options.context = values.context;
  // recordBooleanFlag 已把值收敛为 "true"/"false"；缺省不写字段＝false（MCP 侧默认 false）
  if (flags.caseSensitive !== undefined) options.caseSensitive = flags.caseSensitive === "true";
  // readRank 已把值收敛为 "bm25" / "structure"；缺省不写字段＝默认 bm25（MCP 侧默认 bm25）
  if (flags.rank === "bm25" || flags.rank === "structure") options.rank = flags.rank;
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
 * 动作判定：`--search` 优先，其次"位置标题或 --line"，再其次"outline 续读旗标"，都没有才是首窗 outline。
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
  if (action === "search") return buildSearch(path, flags, values);
  if (action === "section") return buildSection(path, heading, values);
  return buildOutline(path, values, flags);
}

export function parseArgs(argv: string[]): ParseResult {
  const scanned = scanArgv(argv);
  if ("error" in scanned) return { ok: false, message: scanned.error };
  return buildOptions(scanned.positionals, scanned.flags);
}
