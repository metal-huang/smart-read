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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { composeOutput } from "../../src/cli/render.js";
import { Runtime } from "../../src/runtime.js";
import { UNVERIFIED_DOC_VERSION } from "../../src/types.js";
import type { Envelope } from "../../src/types.js";
import { runCliProcess, TMP, FAKE_HOME } from "../helpers/cli.js";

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

async function mcpSearch(path: string, query: string): Promise<Envelope> {
  return handleSearch({ path, query }, mcpRuntime());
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
 * MCP 文本 → 期望的 stdout 字节。CLI 的 stdout 恒等于「内容本体 + 恰好一个末尾换行」，
 * 而内容本体自己也可能以换行收尾（节末是空行时 `payload.content` 就是这样），
 * 故期望值必须走与生产同一份 `composeOutput`——手写 `text + "\n"` 会在那种文档上多一个换行。
 */
const expectedStdout = (text: string): string => composeOutput(text);

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  mkdirSync(FAKE_HOME, { recursive: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("验收 1/2：三个动作各有集成测试，默认输出是地图", () => {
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

describe("验收 8：内容形态与 MCP 逐字一致（三条全等断言）", () => {
  it("outline stdout 与 MCP payload.structure.outline 全等", async () => {
    const r = await runCliProcess([STRUCTURED]);
    const envelope = await mcpOutline(STRUCTURED);
    const mcpText = payloadText(envelope, "structure", "outline");
    expect(r.stdout).toBe(expectedStdout(mcpText));
    // 除末尾那一个换行外逐字相同（无裁剪、无重排、无追加说明句）
    expect(stripTrailingNewline(r.stdout)).toBe(mcpText.replace(/\n$/, ""));
  });

  it("section stdout 与 MCP payload.content 全等（标题定位）", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分"]);
    const envelope = await mcpSection(STRUCTURED, { heading: "服务划分" });
    const mcpText = payloadText(envelope, "content");
    expect(r.stdout).toBe(expectedStdout(mcpText));
    expect(stripTrailingNewline(r.stdout)).toBe(mcpText.replace(/\n$/, ""));
  });

  it("section stdout 与 MCP payload.content 全等（行号定位）", async () => {
    const r = await runCliProcess([STRUCTURED, "--line", "9"]);
    const envelope = await mcpSection(STRUCTURED, { sectionLine: 9 });
    const mcpText = payloadText(envelope, "content");
    expect(r.stdout).toBe(expectedStdout(mcpText));
    expect(stripTrailingNewline(r.stdout)).toBe(mcpText.replace(/\n$/, ""));
  });

  it("search stdout 与 MCP payload.results 全等", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    const envelope = await mcpSearch(STRUCTURED, "网关");
    const mcpText = payloadText(envelope, "results");
    expect(r.stdout).toBe(expectedStdout(mcpText));
    expect(stripTrailingNewline(r.stdout)).toBe(mcpText.replace(/\n$/, ""));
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

describe("验收 7：输出里不含 JSON 结构与 MCP 元数据字段名", () => {
  /** 三个动作的 stdout 都不许出现的痕迹：JSON 结构字符与元数据字段名 */
  const FORBIDDEN = [
    "structure_level",
    "doc_version",
    "payload_bytes",
    "next_actions_hint",
    "notices",
    "structure_quality",
    "file_meta",
    "breadcrumb",
    "children",
    "{",
    "}",
    '"',
  ];

  /**
   * 例外说明：outline 与 search 的**内容本身**合法地含 `{`、`}`、`"`——目录尾注 `{起-止 子节数 规模}`
   * 与锚点行 `{起-止}` 是 MCP 的既有产物（DESIGN §4.2/§4.4 明令原样保留）。故验收 7 对这两种动作
   * 只查**字段名**，不查花括号与引号；section 的正文是纯原文，可以查全套。
   * 这条区分不是放宽标准，而是验收 7 与验收 8（原样保留尾注）在字面上的冲突点，按 §4 拍板取后者。
   */
  const FIELD_NAMES = FORBIDDEN.filter((t) => t.length > 1);

  it("outline 不含任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED]);
    for (const token of FIELD_NAMES) expect(r.stdout).not.toContain(token);
  });

  it("section 不含 JSON 结构字符与任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分"]);
    for (const token of FORBIDDEN) expect(r.stdout).not.toContain(token);
  });

  it("search 不含任何元数据字段名", async () => {
    const r = await runCliProcess([STRUCTURED, "--search", "网关"]);
    for (const token of FIELD_NAMES) expect(r.stdout).not.toContain(token);
  });
});

describe("验收 3：-o 写文件后 stdout 为空，文件内容与不带 -o 时的 stdout 一致", () => {
  it("section：stdout 安静、文件内容与 stdout 版本逐字节相同", async () => {
    const target = join(TMP, "section-out.md");
    const plain = await runCliProcess([STRUCTURED, "服务划分"]);
    const written = await runCliProcess([STRUCTURED, "服务划分", "-o", target]);
    expect(written.code).toBe(0);
    expect(written.stdout).toBe("");
    expect(readFileSync(target, "utf8")).toBe(plain.stdout);
  });

  it("outline：stdout 安静、文件内容与 stdout 版本逐字节相同", async () => {
    const target = join(TMP, "outline-out.md");
    const plain = await runCliProcess([STRUCTURED]);
    const written = await runCliProcess([STRUCTURED, "-o", target]);
    expect(written.code).toBe(0);
    expect(written.stdout).toBe("");
    expect(readFileSync(target, "utf8")).toBe(plain.stdout);
  });

  it("search：stdout 安静、文件内容与 stdout 版本逐字节相同", async () => {
    const target = join(TMP, "search-out.md");
    const plain = await runCliProcess([STRUCTURED, "--search", "网关"]);
    const written = await runCliProcess([STRUCTURED, "--search", "网关", "-o", target]);
    expect(written.code).toBe(0);
    expect(written.stdout).toBe("");
    expect(readFileSync(target, "utf8")).toBe(plain.stdout);
  });

  it("-o 写入失败：退出码 2，原因进 stderr，stdout 仍为空", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分", "-o", join(TMP, "no-such-dir", "x.md")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("cannot write");
  });
});

describe("验收 4：退出码三档", () => {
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

describe("验收 5：四种降级路径都不抛异常", () => {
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

describe("stdout 只放内容、诊断走 stderr", () => {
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
    // 造一份单节超 sectionByteBudget(6000B) 的文档
    const big = join(TMP, "big-section.md");
    const body = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 段正文，用于把这一节撑过单节预算。`).join("\n\n");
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

describe("可管道组合（验收：无装饰、无行尾空格）", () => {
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
