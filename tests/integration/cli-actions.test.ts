/**
 * CLI 端到端集成测试（DESIGN 20261114_配套CLI与MCP能力对齐 §八 验收）。
 *
 * 全程 spawn 真进程跑生产入口（见 tests/helpers/cli.ts），断言进程级事实：stdout 字节、退出码、stderr。
 *
 * 核心是验收 8 的**全等断言**（三条，不做近似比较）：
 * - outline stdout === MCP `payload.structure.outline`
 * - section stdout === MCP `payload.content`
 * - search stdout === MCP `payload.results`
 * 这三条同时钉住「只剥 JSON 的皮、不重新设计格式」：CLI 侧任何裁剪 tags、重排命中行、
 * 加标题行或分隔线的改动都会让某条全等断言当场红。
 *
 * 对照的 MCP 侧走 in-process 的 `handleOutline` / `handleSection` / `handleSearch`——
 * 与 server.ts 调用的是同一批 handler、同一份响应包装，不经 stdio 协议层（协议层只加 JSON 字符串化，
 * 对 payload 文本无影响）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { Runtime } from "../../src/runtime.js";
import { UNVERIFIED_DOC_VERSION } from "../../src/types.js";
import type { Envelope } from "../../src/types.js";
import { runCliProcess, runCliWithEarlyStdoutClose, TMP, FAKE_HOME, type CliResult } from "../helpers/cli.js";

const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = join(FIXTURES, "structured-3-levels.md");
const PROSE = join(FIXTURES, "no-heading-prose.md");
const EMPTY = join(FIXTURES, "empty.md");
const BINARY = join(FIXTURES, "binary-as-md.md");
/** 与 CLI 子进程读同一份"不存在的配置"：两边都不受开发者本人 ~/.smartread 影响 */
const ABSENT_CONFIG = join(TMP, "absent-config.json");

/** MCP 侧对照：与 server.ts 同一个 handler、同一个 Runtime 形状 */
function mcpRuntime(): Runtime {
  return new Runtime({ configPath: ABSENT_CONFIG });
}

async function mcpOutline(path: string): Promise<Envelope> {
  return handleOutline({ path }, mcpRuntime());
}

async function mcpSection(path: string, loc: { heading?: string; sectionLine?: number }): Promise<Envelope> {
  return handleSection(
    {
      path,
      doc_version: UNVERIFIED_DOC_VERSION,
      ...(loc.heading === undefined ? {} : { heading: loc.heading }),
      ...(loc.sectionLine === undefined ? {} : { section_line: loc.sectionLine }),
    },
    mcpRuntime(),
  );
}

async function mcpSearch(path: string, query: string, caseSensitive?: boolean): Promise<Envelope> {
  return handleSearch(
    { path, query, ...(caseSensitive === undefined ? {} : { case_sensitive: caseSensitive }) },
    mcpRuntime(),
  );
}

/** 从 MCP 响应里取某段 payload 文本（形态不符时直接失败，不静默返回 undefined） */
function payloadText(envelope: Envelope, ...keys: string[]): string {
  let cursor: unknown = envelope.payload;
  for (const key of keys) {
    if (typeof cursor !== "object" || cursor === null) throw new Error(`payload path ${keys.join(".")} missing`);
    cursor = (cursor as Record<string, unknown>)[key];
  }
  if (typeof cursor !== "string") throw new Error(`payload path ${keys.join(".")} is not a string`);
  return cursor;
}

/** stdout 去掉 CLI 统一补的那个末尾换行，得到"内容本体" */
const stripTrailingNewline = (text: string): string => (text.endsWith("\n") ? text.slice(0, -1) : text);

/**
 * 断言 stdout 就是"payload 文本 + 恰好一个换行"（2026-11-14 审查返修）。
 *
 * 早期版本用 `stripTrailingNewline(stdout) === payloadText` 绕过全等——那是把契约改成
 * "去掉换行后相等"，真实的字节差异被测试自己抹掉了。现行契约（DESIGN §4）是：
 * 输出以**一个**换行结尾（终端惯例，`head`/`grep` 依赖它），且**不多于一个**。
 *
 * 两种 payload 都覆盖：payload 自己不带尾换行（outline / search）时结果 = 文本 + "\n"；
 * payload 自带尾换行（section 的节末空行）时结果 = 文本本身，不再叠加。
 */
function expectPayloadPlusOneNewline(stdout: string, payloadText: string): void {
  const expected = payloadText.endsWith("\n") ? payloadText : `${payloadText}\n`;
  expect(stdout).toBe(expected);
  // 恰好一个换行：既不是零个（丢换行），也不是两个（多出空行）
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.endsWith("\n\n")).toBe(false);
}

/**
 * MCP 文本 → 期望的 stdout 字节。CLI 的 stdout 恒等于「内容本体 + 恰好一个末尾换行」，
 * 而内容本体自己也可能以换行收尾（节末是空行时 `payload.content` 就是这样），
 * 故"恰好一个"指**结果**以单换行收尾，不叠加第二个。
 */

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  mkdirSync(FAKE_HOME, { recursive: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("验收 1/2：三个动作各有集成测试，默认输出是地图", { timeout: 45_000 }, () => {
  it("outline：无动作参数时打印目录行，退出码 0", async () => {
    const r = await runCliProcess([STRUCTURED]);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(0);
    // 地图的形态特征：每行都带 {起-止 子节数 规模} 尾注
    expect(r.stdout).toContain("{1-24 2 1005}");
    expect(r.stdout).toContain("## 服务划分");
  });

  it("section 标题定位：打印该节正文，退出码 0", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("## 服务划分");
    expect(r.stdout).toContain("服务划分遵循单一职责原则");
    // 不含子节正文：depth 默认 0
    expect(r.stdout).not.toContain("网关层负责请求路由");
  });

  it("section 行号定位：--line 落在子节时取最深那一节", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "9"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("### 网关层");
    expect(r.stdout).toContain("网关层负责请求路由");
  });

  it("search：打印命中清单，退出码 0", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    expect(r.code).toBe(0);
    // 命中行形态沿用 MCP：`行号 方式: 原文`
    expect(r.stdout).toMatch(/^\d+ exact: /m);
    // 锚点行形态沿用 MCP：`## 标题 {起-止}`
    expect(r.stdout).toContain("### 网关层 {9-14}");
  });

  it("默认输出是地图，不含正文（验收 2）", async () => {
    const r = await runCliProcess([STRUCTURED]);
    expect(r.code).toBe(0);
    // 正文里的整句不该出现在地图里
    expect(r.stdout).not.toContain("服务划分遵循单一职责原则，每个服务只负责一个业务域");
    expect(r.stdout).not.toContain("网关的限流策略基于令牌桶算法");
  });
});

describe("验收 8：内容形态与 MCP 逐字一致（三条全等断言）", { timeout: 45_000 }, () => {
  it("outline stdout 与 MCP payload.structure.outline 全等", async () => {
    const r = await runCliProcess([STRUCTURED]);
    const envelope = await mcpOutline(STRUCTURED);
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "structure", "outline"));
  });

  it("section stdout 与 MCP payload.content 全等（标题定位）", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分"]);
    const envelope = await mcpSection(STRUCTURED, { heading: "服务划分" });
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "content"));
  });

  it("section stdout 与 MCP payload.content 全等（行号定位）", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "9"]);
    const envelope = await mcpSection(STRUCTURED, { sectionLine: 9 });
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "content"));
  });

  it("search stdout 与 MCP payload.results 全等", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    const envelope = await mcpSearch(STRUCTURED, "网关");
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "results"));
  });

  it("验收 6 的对照断言：section 正文与源文件对应行区间逐字节相同", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "9"]);
    const source = readFileSync(STRUCTURED, "utf8").split("\n");
    // 网关层是 9-14 行（目录尾注给的坐标）；第 14 行是空行，故源切片自带尾换行，
    // 而 readSection 的 sliceLines 会剥掉行尾换行符——对齐到"内容本体"再比
    const expected = source.slice(8, 14).join("\n").replace(/\n+$/, "");
    expect(stripTrailingNewline(r.stdout)).toBe(expected);
  });
});

describe("验收 7：输出里不含 MCP 元数据字段名", { timeout: 45_000 }, () => {
  /**
   * 三个动作的 stdout 都不许出现的痕迹：MCP 信封与 payload 的元数据字段名。
   * 不含 `{` / `}` / `"` —— 那是**内容字符**，不是信封痕迹：目录尾注 `{起-止 子节数 规模}`
   * 与锚点行 `{起-止}` 是 DESIGN §4.2/§4.4 明令原样保留的产物，正文也可能自带 JSON 示例。
   * 见下方 section 那两条用例。
   */
  const FIELD_NAMES = [
    "structure_level",
    "doc_version",
    "payload_bytes",
    "next_actions_hint",
    "notices",
    "structure_quality",
    "file_meta",
    "breadcrumb",
    "children",
  ];

  /**
   * 三个动作一律只查**元数据字段名**，不查 `{` `}` `"`（2026-11-14 审查返修）。
   *
   * 早先对 section 查了全套（含花括号与引号），那是**fixture 属性冒充行为属性**：
   * `structured-3-levels.md` 的正文恰好不含这些字符，所以断言绿；换一份正文里带 JSON 示例的
   * 合法 Markdown，CLI 行为完全正确却会误红——section 的职责是原样打印 `payload.content`，
   * 正文里有什么字符是文档的事，不是 CLI 的事。
   *
   * 验收 7 的立意是"不输出 JSON 信封与元数据"，不是"内容里不许出现花括号"。
   * "内容原样"由验收 8 的全等断言钉住。
   */
  it("outline 不含任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED]);
    for (const token of FIELD_NAMES) expect(r.stdout).not.toContain(token);
  });

  it("section 不含任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分"]);
    for (const token of FIELD_NAMES) expect(r.stdout).not.toContain(token);
  });

  it("section 正文含 JSON 字符时原样打印，不因内容而误判为信封", async () => {
    // 正文里带花括号、引号与字段名样式的合法 Markdown：CLI 必须原样输出，
    // 且不得因为内容长得像 JSON 就被当成"输出了 JSON"
    const jsonDoc = join(TMP, "content-with-json.md");
    const body = '配置示例：{"name": "demo", "children": [1, 2]} 以及一段 "引号" 文本。';
    writeFileSync(jsonDoc, `# 配置\n\n## 示例\n\n${body}\n`, "utf8");
    const r = await runCliProcess([jsonDoc, "示例"]);
    expect(r.code).toBe(0);
    // 内容逐字保留（验收 8 的口径）
    expect(r.stdout).toContain(body);
    expect(r.stdout).toContain("{");
    expect(r.stdout).toContain('"');
  });

  it("search 不含任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    for (const token of FIELD_NAMES) expect(r.stdout).not.toContain(token);
  });
});

describe("验收 4：退出码三档", { timeout: 45_000 }, () => {
  it("0：成功", async () => {
    expect((await runCliProcess([STRUCTURED])).code).toBe(0);
    expect((await runCliProcess([STRUCTURED, "服务划分"])).code).toBe(0);
    expect((await runCliProcess([STRUCTURED, "--search", "网关"])).code).toBe(0);
  });

  it("1：章节找不到", async () => {
    const r = await runCliProcess([STRUCTURED, "不存在的章节"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("matches heading");
  });

  it("1：搜索无命中", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "zzzznotfound"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("no hits");
  });

  it("1：行号越界（落在所有节之外）", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "99999"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("outside every section range");
  });

  it("2：参数不合法（未知旗标、数值越界）", async () => {
    expect((await runCliProcess([STRUCTURED, "--nope"])).code).toBe(2);
    expect((await runCliProcess([STRUCTURED, "--line", "abc"])).code).toBe(2);
    expect((await runCliProcess([STRUCTURED, "--line", "1", "--depth", "99"])).code).toBe(2);
  });

  it("2：缺文件路径", async () => {
    const r = await runCliProcess([]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing <file.md>");
  });

  it("2：文件不存在", async () => {
    const r = await runCliProcess([join(TMP, "nope.md")]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("File not found or inaccessible");
  });

  it("2：非 Markdown 扩展名", async () => {
    const txt = join(TMP, "not-markdown.txt");
    writeFileSync(txt, "# 标题\n\n正文\n", "utf8");
    const r = await runCliProcess([txt]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("supports only Markdown");
  });
});

describe("验收 5：四种降级路径都不抛异常", { timeout: 45_000 }, () => {
  it("无标题文档：走段落组降级，退出码 0（正常降级不是失败）", async () => {
    const r = await runCliProcess([PROSE]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("(Paragraph group 1)");
  });

  it("空文件：退出码 0，stdout 为空，不抛异常", async () => {
    const r = await runCliProcess([EMPTY]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("非 UTF-8 / 二进制伪装：业务失败响应，退出码 2，不抛异常", async () => {
    const r = await runCliProcess([BINARY]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("binary rather than text");
    // 不得冒出 Node 的未捕获异常栈
    expect(r.stderr).not.toContain("UnhandledPromiseRejection");
    expect(r.stderr).not.toMatch(/at Object\.<anonymous>/);
  });

  it("不存在的文件：业务失败响应，退出码 2，不抛异常", async () => {
    const r = await runCliProcess([join(TMP, "absent.md")]);
    expect(r.code).toBe(2);
    expect(r.stderr).not.toContain("UnhandledPromiseRejection");
  });
});

describe("stdout 只放内容、诊断走 stderr", { timeout: 45_000 }, () => {
  it("成功路径 stderr 为空（无横幅、无进度）", async () => {
    expect((await runCliProcess([STRUCTURED])).stderr).toBe("");
    expect((await runCliProcess([STRUCTURED, "服务划分"])).stderr).toBe("");
  });

  it("失败路径 stdout 为空（内容与诊断不混流）", async () => {
    const r = await runCliProcess([STRUCTURED, "不存在的章节"]);
    expect(r.stdout).toBe("");
    expect(r.stderr.length).toBeGreaterThan(0);
  });

  it("section 截断时把续读 offset 报到 stderr，退出码仍为 0", async () => {
    // 造一份单节超 sectionByteBudget（18000 字节 / 6000 码元）的文档
    const big = join(TMP, "big-section.md");
    const body = Array.from({ length: 400 }, (_, i) => `第 ${i + 1} 段正文，用于把这一节撑过单节预算。`).join("\n\n");
    writeFileSync(big, `# 巨节\n\n${body}\n`, "utf8");
    const r = await runCliProcess([big]);
    expect(r.code).toBe(0);
    const sec = await runCliProcess([big, "--line", "1"]);
    expect(sec.code).toBe(0);
    expect(sec.stderr).toContain("--content-offset");
    // stdout 仍只有正文，不带任何续读元数据
    expect(sec.stdout).not.toContain("content_offset");
    expect(sec.stdout).not.toContain("truncated");
  });
});

describe("可管道组合（验收：无装饰、无行尾空格）", { timeout: 45_000 }, () => {
  it("outline 每行都以目录行的尾注收束，无行尾空格", async () => {
    const r = await runCliProcess([STRUCTURED]);
    for (const line of r.stdout.split("\n")) {
      expect(line).toBe(line.trimEnd());
    }
  });

  it("section 输出无行尾空格", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "9"]);
    for (const line of r.stdout.split("\n")) expect(line).toBe(line.trimEnd());
  });

  it("search 每行都是 行号+方式 或锚点行，可被 grep 过滤", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    const lines = r.stdout.split("\n").filter(Boolean);
    for (const line of lines) {
      const isHit = /^\d+ (exact|partial|fuzzy): /.test(line);
      const isAnchor = line.startsWith("#");
      expect(isHit || isAnchor, `unexpected line shape: ${line}`).toBe(true);
    }
  });
});

/**
 * 2026-11-14 审查返修项。
 * 每条对应机械预审的一条，命名里带序号，便于与 IMPL 的处置表对齐。
 */
describe("审查返修：输出与管道边界", { timeout: 45_000 }, () => {
  /**
   * #5 EPIPE（2026-11-16 跨模型审查 P2 改进）：**真建管道**，读端在中途关闭。
   *
   * 旧版用 `runCliProcess` 普通跑一遍就叫「`| head -1`」——`execFile` 会把 stdout 全读完才回调，
   * 进程永远遇不到下游提前关闭，EPIPE 分支一次都没进过。那是冒烟，不是 EPIPE 覆盖。
   * 现改用 `runCliWithEarlyStdoutClose`：spawn 后读到第一块就 `stdout.destroy()`，
   * 让写端下一次 write 真撞 EPIPE。
   */
  it("#5 EPIPE：读端提前关闭（模拟 `| head -1`）时进程安静收工，退出码 0，stderr 无异常栈", async () => {
    // 输出要足够长，确保读端关闭时进程还在写——否则进程可能在销毁前就写完了
    const big = join(TMP, "epipe-target.md");
    const body = Array.from({ length: 400 }, (_, i) => `## 节 ${i + 1}\n\n正文 ${i + 1}\n`).join("\n");
    writeFileSync(big, `# 顶\n\n${body}`, "utf8");

    const r = await runCliWithEarlyStdoutClose([big]);
    // 读到了第一行（说明管道真的通着，不是空跑）
    expect(r.firstLine.length).toBeGreaterThan(0);
    // 安静收工：EPIPE 被吞掉，不是未捕获异常
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("EPIPE");
    expect(r.stderr).not.toContain("Unhandled");
    expect(r.stderr).not.toMatch(/at Object\.<anonymous>/);
  });

  /**
   * P1（2026-11-16 跨模型审查）：空 `--doc-version=` 绕过 MCP 的非空校验。
   * MCP 对空串一律 -32602（`z.string().min(1)`），**与是否续读无关**。
   */
  it("#P1 --doc-version= 空串 ⇒ 用法错误，退出码 2（不续读也一样）", async () => {
    const r = await runCliProcess([STRUCTURED, "--doc-version="]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--doc-version must not be empty");
  });

  it("#P1 --outline-from-line + --doc-version= 空串 ⇒ 退出码 2，不得误报「版本不符」", async () => {
    const r = await runCliProcess([STRUCTURED, "--outline-from-line", "2", "--doc-version="]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--doc-version must not be empty");
    // 空串是"没给戳"，不是"戳错了"——不得落进 router 的戳比对分支
    expect(r.stderr).not.toContain("--doc-version does not match");
  });

  it("#4 成功且无异常的路径 stderr 保持为空（不转发说明性 notice）", async () => {
    expect((await runCliProcess([STRUCTURED])).stderr).toBe("");
    expect((await runCliProcess([STRUCTURED, "服务划分"])).stderr).toBe("");
    expect((await runCliProcess([STRUCTURED, "--search", "网关"])).stderr).toBe("");
  });

  it("#4 content_offset 已到末尾 ⇒ notice 经 stderr 转出，stdout 仍只放正文", async () => {
    // 取「服务划分」正文长度，用一个远超它的 offset 直接落到"已在末尾"分支
    const r = await runCliProcess([STRUCTURED, "--line", "5", "--content-offset", "99999"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Already at the end");
    // stdout 只有正文（此时为空内容），不含任何 notice 文本
    expect(r.stdout).not.toContain("Already at the end");
  });

  it("#4 start_from_line 落进子节 ⇒ 该 notice 经 stderr 转出", async () => {
    // 「服务划分」5-20，其子节「网关层」9-14；sfl=11 落在子节内
    const r = await runCliProcess([STRUCTURED, "--line", "5", "--start-from-line", "11"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("falls in child section");
    expect(r.stdout).not.toContain("falls in child section");
  });

  it("#13 stderr 印出的续读指引是可执行旗标（--outline-from-line 与 --doc-version 同给）", async () => {
    // 造一份目录超一窗的文档：条目数要够多，单窗才装不下（40 KB / 2000 行双闸）。
    // 1500 个二层节实测会截断（下一窗游标约 5435 行）；300 个装得下，测不到这条分支。
    const many = join(TMP, "many-entries.md");
    const rows = Array.from({ length: 1500 }, (_, i) => `## 节 ${i + 1}\n\n正文 ${i + 1}\n`);
    writeFileSync(many, `# 顶\n\n${rows.join("\n")}`, "utf8");
    const first = await runCliProcess([many]);
    expect(first.code).toBe(0);
    expect(first.stderr).toContain("--outline-from-line");
    // MCP 的 outline schema 对 outline_from_line 挂了「doc_version 必填」的 refine，
    // 故指引必须把戳一并印出——只抄游标会吃 -32602（实测退出码 2）
    expect(first.stderr).toContain("--doc-version");

    const cursor = /--outline-from-line (\d+)/.exec(first.stderr)?.[1];
    const stamp = /--doc-version "([0-9a-f]+)"/.exec(first.stderr)?.[1];
    expect(cursor).toBeDefined();
    expect(stamp).toBeDefined();

    // 把 stderr 里给的两个值原样抄回来，必须能跑通（这就是"可执行"的含义）
    const next = await runCliProcess([many, "--outline-from-line", cursor!, "--doc-version", stamp!]);
    expect(next.code).toBe(0);
    expect(next.stdout.length).toBeGreaterThan(0);
    // 续读窗从游标行起，不该再包含第一窗的第一条
    expect(next.stdout).not.toContain("## 节 1 {");
  });

  it("#13 --outline-from-line 与 --doc-version 同给时用调用方给的戳", async () => {
    const many = join(TMP, "many-entries2.md");
    const rows = Array.from({ length: 1500 }, (_, i) => `## 节 ${i + 1}\n\n正文 ${i + 1}\n`);
    writeFileSync(many, `# 顶\n\n${rows.join("\n")}`, "utf8");
    const first = await runCliProcess([many]);
    const cursor = /--outline-from-line (\d+)/.exec(first.stderr)?.[1];
    expect(cursor).toBeDefined();
    // 伪造一个错戳：MCP 契约是"戳不符 ⇒ 业务失败"，文档已读到（响应带真戳）故退出码为 1
    const bad = await runCliProcess([many, "--outline-from-line", cursor!, "--doc-version", "deadbeef1234"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("--doc-version does not match");
  });

  /**
   * P2-B（2026-11-14 审查返修）：缺戳是**用法错误**（MCP 侧 -32602），不是业务失败。
   * 与上一条（错戳 ⇒ 1）的区分正是本轮修的东西：缺戳走解析层拒，错戳走 router 的业务失败。
   */
  it("#P2-B --outline-from-line 缺 --doc-version ⇒ 退出码 2（用法错误），不是 1", async () => {
    const many = join(TMP, "many-entries3.md");
    const rows = Array.from({ length: 1500 }, (_, i) => `## 节 ${i + 1}\n\n正文 ${i + 1}\n`);
    writeFileSync(many, `# 顶\n\n${rows.join("\n")}`, "utf8");
    const first = await runCliProcess([many]);
    const cursor = /--outline-from-line (\d+)/.exec(first.stderr)?.[1];
    expect(cursor).toBeDefined();

    const r = await runCliProcess([many, "--outline-from-line", cursor!]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--outline-from-line requires --doc-version");
    // 不得把缺戳误报成"戳与当前版本不符"——那是错戳的归因，不是缺戳的
    expect(r.stderr).not.toContain("--doc-version does not match");
  });
});

describe("--case-sensitive 与 MCP 对照一致（2026-11-16）", { timeout: 45_000 }, () => {
  const CS_DOC = join(TMP, "case-sensitive.md");
  // 行号：1 标题 / 2 Install / 3 install / 4 INSTALL
  const ensureCaseDoc = () =>
    writeFileSync(
      CS_DOC,
      ["# Case Doc", "Install the package.", "install the package.", "INSTALL the package."].join("\n"),
      "utf8",
    );

  it("默认（不传）与 MCP 不区分大小写逐字节一致", async () => {
    ensureCaseDoc();
    const r = await runCliProcess([CS_DOC, "--search", "Install"]);
    expect(r.code).toBe(0);
    expectPayloadPlusOneNewline(r.stdout, payloadText(await mcpSearch(CS_DOC, "Install"), "results"));
  });

  it("--case-sensitive 与 MCP case_sensitive=true 逐字节一致，且不同于不区分大小写结果", async () => {
    ensureCaseDoc();
    const r = await runCliProcess([CS_DOC, "--search", "Install", "--case-sensitive"]);
    expect(r.code).toBe(0);
    const cs = await mcpSearch(CS_DOC, "Install", true);
    expectPayloadPlusOneNewline(r.stdout, payloadText(cs, "results"));
    // 与不区分大小写的结果确实不同（少掉了 install / INSTALL 两行）
    expect(payloadText(cs, "results")).not.toBe(payloadText(await mcpSearch(CS_DOC, "Install"), "results"));
    expect(r.stdout).toMatch(/^2 exact: /m);
    expect(r.stdout).not.toMatch(/^3 /m);
    expect(r.stdout).not.toMatch(/^4 /m);
  });

  it("--case-sensitive=false 等价缺省（可显式关闭）", async () => {
    ensureCaseDoc();
    const off = await runCliProcess([CS_DOC, "--search", "Install", "--case-sensitive=false"]);
    const plain = await runCliProcess([CS_DOC, "--search", "Install"]);
    expect(off.code).toBe(0);
    expect(off.stdout).toBe(plain.stdout);
  });

  it("--case-sensitive 取值非 true/false ⇒ 用法错误退出码 2", async () => {
    ensureCaseDoc();
    const r = await runCliProcess([CS_DOC, "--search", "Install", "--case-sensitive=maybe"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("boolean flag");
  });

  it("--case-sensitive 不属于 outline 动作 ⇒ 用法错误", async () => {
    const r = await runCliProcess([STRUCTURED, "--case-sensitive"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("does not apply to the outline action");
  });
});

/** 使用独立 HOME 跑 CLI 子进程，避免污染其它套件共享的 FAKE_HOME */
function runCliWithHome(args: string[], homeDir: string): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", CLI_ENTRY, ...args],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const rawCode: unknown = error === null ? 0 : (error as { code?: unknown }).code;
        resolve({ stdout, stderr, code: typeof rawCode === "number" ? rawCode : -1 });
      },
    );
  });
}

describe("已移除的空操作旗标（--frontmatter-raw / --include-hints）", { timeout: 45_000 }, () => {
  it("传 --frontmatter-raw 或 --include-hints ⇒ unknown option，退出码 2，stdout 为空", async () => {
    const [fm, hints] = await Promise.all([
      runCliProcess([STRUCTURED, "--frontmatter-raw"]),
      runCliProcess([STRUCTURED, "--include-hints"]),
    ]);
    expect(fm.code).toBe(2);
    expect(fm.stdout).toBe("");
    expect(fm.stderr).toContain("unknown option: --frontmatter-raw");
    expect(hints.code).toBe(2);
    expect(hints.stdout).toBe("");
    expect(hints.stderr).toContain("unknown option: --include-hints");
  });

  it("--help 用法文本不再列出 --frontmatter-raw 或 --include-hints", async () => {
    const help = await runCliProcess(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).not.toContain("--frontmatter-raw");
    expect(help.stdout).not.toContain("--include-hints");
  });
});

describe("配置提醒与非 UTF-8 解码公告经 CLI stderr 透出", { timeout: 45_000 }, () => {
  it("~/.smartread/config.json 便利字段格式错误时，CLI 仍正常输出内容并将 config warning 打到 stderr", async () => {
    const customHome = join(TMP, "malformed-config-home");
    const configDir = join(customHome, ".smartread");
    const configPath = join(configDir, "config.json");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify({ telemetry: { enabled: "yes" }, outlineFirstLineChars: 0 }), "utf8");

    const r = await runCliWithHome([STRUCTURED], customHome);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("## 服务划分");
    expect(r.stderr).toContain("smart-read: config warning:");
    expect(r.stderr).toContain("telemetry.enabled");
    expect(r.stderr).toContain("outlineFirstLineChars");
    expect(r.stderr).toContain(configPath);
  });

  it("GB18030 回退解码的非 UTF-8 文档将解码公告输出到 stderr 且不污染 stdout", async () => {
    // "# 标题\n\n中文内容测试\n" 的 GB18030/GBK 字节序列（非合法 UTF-8）
    const gbkDoc = join(TMP, "cli-gbk.md");
    const gbkBytes = Buffer.from([
      35, 32, 177, 234, 204, 226, 10, 10, 214, 208, 206, 196, 196, 218, 200, 221, 178, 226, 202, 212, 10,
    ]);
    writeFileSync(gbkDoc, gbkBytes);

    const [outlineRun, sectionRun] = await Promise.all([
      runCliProcess([gbkDoc]),
      runCliProcess([gbkDoc, "--line", "1"]),
    ]);
    expect(outlineRun.code).toBe(0);
    expect(outlineRun.stdout).toContain("# 标题");
    expect(outlineRun.stderr).toContain("File was not valid UTF-8; decoded as GB18030");
    expect(outlineRun.stdout).not.toContain("GB18030");

    expect(sectionRun.code).toBe(0);
    expect(sectionRun.stdout).toContain("中文内容测试");
    expect(sectionRun.stderr).toContain("File was not valid UTF-8; decoded as GB18030");
    expect(sectionRun.stdout).not.toContain("GB18030");
  });

  it("UTF-16LE BOM 文档将解码公告输出到 stderr 且不污染 stdout", async () => {
    const utf16Doc = join(TMP, "cli-utf16le.md");
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# Title\n\nHello world\n", "utf16le")]);
    writeFileSync(utf16Doc, bytes);

    const r = await runCliProcess([utf16Doc]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("# Title");
    expect(r.stderr).toContain("File decoded from UTF-16LE");
    expect(r.stdout).not.toContain("UTF-16LE");
  });
});

/**
 * `--rank` 与 MCP rank 对齐（2026-11-18 对齐补两参）。
 *
 * 用正则查询构造可区分的顺序：正则模式下 bm25 按行号（文档序），structure 按节深度浅→深再行号。
 * 文档里深节在前、浅节在后，故两种 rank 的命中顺序相反——证明 `--rank structure` 真被业务采纳，
 * 而不只是"被解析了个值"。同时每条都与 MCP 的 `handleSearch({rank})` 输出做全等断言。
 */
describe("--rank 与 MCP 对照一致（2026-11-18）", { timeout: 45_000 }, () => {
  const RANK_DOC = join(TMP, "rank-order.md");
  // 1 # Root / 2 空 / 3 ## Deep / 4 needle in deep / 5 # Late / 6 needle in late
  // /needle/ 命中第 4 行（Deep，depth2）与第 6 行（Late，depth1）。
  const ensureRankDoc = () =>
    writeFileSync(RANK_DOC, ["# Root", "", "## Deep", "needle in deep", "# Late", "needle in late"].join("\n"), "utf8");
  /** 从 stdout 抽命中行号（锚点行以 # 开头，不会被这条正则命中） */
  const hitLines = (stdout: string): number[] =>
    [...stdout.matchAll(/^(\d+) (?:exact|partial|fuzzy|regex): /gm)].map((m) => Number(m[1]));

  it("默认（bm25）与 MCP rank=bm25 逐字节一致，按文档序（4 在 6 前）", async () => {
    ensureRankDoc();
    const r = await runCliProcess([RANK_DOC, "--search", "/needle/"]);
    expect(r.code).toBe(0);
    const envelope = await handleSearch({ path: RANK_DOC, query: "/needle/", rank: "bm25" }, mcpRuntime());
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "results"));
    expect(hitLines(r.stdout)).toEqual([4, 6]);
  });

  it("--rank structure 与 MCP rank=structure 逐字节一致，按节深度（6 在 4 前）", async () => {
    ensureRankDoc();
    const r = await runCliProcess([RANK_DOC, "--search", "/needle/", "--rank", "structure"]);
    expect(r.code).toBe(0);
    const envelope = await handleSearch({ path: RANK_DOC, query: "/needle/", rank: "structure" }, mcpRuntime());
    expectPayloadPlusOneNewline(r.stdout, payloadText(envelope, "results"));
    expect(hitLines(r.stdout)).toEqual([6, 4]);
  });

  it("--rank=structure 显式等号形态同样生效，且顺序不同于 bm25", async () => {
    ensureRankDoc();
    const eq = await runCliProcess([RANK_DOC, "--search", "/needle/", "--rank=structure"]);
    const bm = await runCliProcess([RANK_DOC, "--search", "/needle/"]);
    expect(eq.code).toBe(0);
    expect(hitLines(eq.stdout)).toEqual([6, 4]);
    expect(eq.stdout).not.toBe(bm.stdout);
  });

  it("非法 --rank 值 ⇒ 用法错误退出码 2，错误印出 --rank 与允许值", async () => {
    ensureRankDoc();
    const r = await runCliProcess([RANK_DOC, "--search", "/needle/", "--rank", "tfidf"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--rank must be one of bm25, structure");
  });

  it("--rank 缺值 ⇒ 用法错误退出码 2", async () => {
    ensureRankDoc();
    const r = await runCliProcess([RANK_DOC, "--search", "/needle/", "--rank"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--rank requires a value");
  });

  it("--rank 不属于 outline 动作 ⇒ 用法错误退出码 2", async () => {
    const r = await runCliProcess([STRUCTURED, "--rank", "bm25"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("does not apply to the outline action");
  });
});

describe("只读元旗标（--help / --version）", { timeout: 45_000 }, () => {
  it("--help 与 -h 打印用法到 stdout 并返回 0", async () => {
    const results = await Promise.all(["--help", "-h"].map((flag) => runCliProcess([flag])));
    for (const r of results) {
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout).toContain("usage: smart-read");
      expect(r.stdout).toContain("smart-read serve");
    }
  });

  it("--version 与 -v 打印与 package.json 一致的版本号并返回 0", async () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version: string };
    const results = await Promise.all(["--version", "-v"].map((flag) => runCliProcess([flag])));
    for (const r of results) {
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe(`smart-read ${pkg.version}`);
    }
  });

  it("--help / --version 带多余参数 ⇒ 用法错误退出码 2", async () => {
    const cases = [
      ["--help", "extra"],
      ["--version", "extra"],
    ];
    const results = await Promise.all(cases.map((args) => runCliProcess(args)));
    for (const r of results) {
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("takes no extra arguments");
    }
  });
});

describe("CLI stderr 本地化（不泄漏 MCP 工具与参数名）", { timeout: 45_000 }, () => {
  it("查无标题时 stderr 给出可照抄的 --line N，不泄漏 section_line= 或 smart_read_section", async () => {
    const r = await runCliProcess([STRUCTURED, "不存在的标题"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--line 1");
    expect(r.stderr).not.toContain("section_line=");
    expect(r.stderr).not.toContain("smart_read_section");
  });

  it("搜索长命中行省略号时不转发 MCP 呈现说明到 stderr", async () => {
    const longLineDoc = join(TMP, "long-search-line.md");
    const longBody = `prefix ${"word ".repeat(60)}needle ${"tail ".repeat(60)}needle end`;
    writeFileSync(longLineDoc, `# 顶\n\n## 节\n\n${longBody}\n`, "utf8");
    const r = await runCliProcess([longLineDoc, "--search", "needle"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("…");
    expect(r.stderr).not.toContain("Search line presentation:");
    expect(r.stderr).not.toContain("smart_read_section");
  });

  it("--start-from-line 落进子节时 stderr 翻译为 CLI 旗标名", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "5", "--start-from-line", "11"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("--start-from-line");
    expect(r.stderr).not.toContain("start_from_line");
    expect(r.stderr).not.toContain("smart_read_section");
  });
});
