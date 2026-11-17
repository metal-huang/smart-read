/**
 * P4 巨节中点入场（2026-10-04）：smart_read_section 的 start_from_line 入参端到端验收。
 * 覆盖：基本中点入场（段首回退 + 截头 notice）、落点在首段（无截头）、落出本节（in-band
 * 失败响应包装）、落进子节（notice + 子节定位凭据 hint）、与 content_offset 同给（offset 胜）、
 * 文头零散行穿线（直读 + 落出文头零散行）、depth=1 时子节照常交付。
 * 断言口径同裁定 24：钉机器可读的值（content 起讫、line_range、h:section_line=N），措辞只断关键词。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";

/** 独占子目录：afterAll 整棵删 TMP，不能连带清走平级套件的临时目录 */
const TMP = fileURLToPath(new URL("../.tmp/p4/", import.meta.url));
const MAIN_DOC = `${TMP}main.md`;
const PREAMBLE_DOC = `${TMP}preamble.md`;
const CRLF_DOC = `${TMP}crlf.md`;
const GIANT_DOC = `${TMP}giant.md`;
/** 300 行巨文头零散行（≈2 万折算 token，超一跳预算必分页）：复审 P2-1「续读页双重量恒定」的载体 */
const BIG_PREAMBLE_DOC = `${TMP}big-preamble.md`;

// 行号布局（断言依赖，改动内容时同步数行）：
//  1 # 大节 / 3 首段 / 5-6 第二段 / 8 第三段 / 10 ## 子节A / 13 ## 子节B
const MAIN_BODY = [
  "# 大节",
  "",
  "首段内容甲。",
  "",
  "第二段乙行五。",
  "行六仍在第二段。",
  "",
  "第三段丙带尾标。",
  "",
  "## 子节A",
  "子节A内容。",
  "",
  "## 子节B",
  "子节B内容。",
].join("\n");

// 1 frontmatter 信息区段 / 3 散行第二段 / 5 # 正文（文头零散行 = 第 1-4 行）
const PREAMBLE_BODY = ["frontmatter 信息区第一段。", "", "散行第二段乙。", "", "# 正文", "正文内容。"].join("\n");

// 与 MAIN_BODY 逐字同内容、仅行尾换 \r\n（2026-10-06 P0-3：CRLF 段间隔 \r\n\r\n 曾永不命中）
const CRLF_BODY = MAIN_BODY.replace(/\n/g, "\r\n");

// 台账 P2-10：本节直接内容超一跳预算（18000B / 6000 码元）且 sfl 落进子节时，子节定位凭据 hint 不得被续读 hint 挤掉。
// 布局：1 # 巨节 / 3-121 共 60 段直接内容（每段 ≥130 字，超预算必截断）/ 123 ## 子节X / 124 子节X内容
const GIANT_FILLER = "这是一段用于撑大篇幅的测试文本，包含足够多的中文常用字，以便触发单节 token 预算截断逻辑，编号";
const GIANT_BODY = `# 巨节\n\n${Array.from({ length: 60 }, (_, i) => `${GIANT_FILLER}${i}。${"填充字".repeat(30)}`).join("\n\n")}\n\n## 子节X\n子节X内容。\n`;

async function setup() {
  // 默认给一个不存在的配置文件路径：用例绝不能受开发者本人的 ~/.smartread/config.json 影响
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function docVersion(client: Client, path: string): Promise<string> {
  const result = await client.callTool({ name: "smart_read_outline", arguments: { path } });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return (JSON.parse(text) as Envelope).doc_version!;
}

async function section(client: Client, args: Record<string, unknown>): Promise<Envelope> {
  const path = (args.path as string | undefined) ?? MAIN_DOC;
  const result = await client.callTool({
    name: "smart_read_section",
    arguments: { ...args, path, doc_version: await docVersion(client, path) },
  });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const contentOf = (env: Envelope): string => (env.payload as { content?: string } | null)?.content ?? "";
const textOf = (env: Envelope): string => `${env.error ?? ""} ${(env.notices ?? []).join(" / ")}`;

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(MAIN_DOC, MAIN_BODY, "utf8");
  writeFileSync(PREAMBLE_DOC, PREAMBLE_BODY, "utf8");
  writeFileSync(CRLF_DOC, CRLF_BODY, "utf8");
  writeFileSync(GIANT_DOC, GIANT_BODY, "utf8");
  writeFileSync(
    BIG_PREAMBLE_DOC,
    [
      ...Array.from({ length: 300 }, (_, i) => `散行第${i + 1}行${"填充文字".repeat(12)}`),
      "",
      "# 正文标题",
      "正文。",
    ].join("\n"),
    "utf8",
  );
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("P4：start_from_line 巨节中点入场（2026-10-04）", () => {
  it("基本中点入场：从落点段首开始给，前段不交付，notice 声明截的是头侧", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 6 });
    expect(env.structure_level).toBe("full");
    // 落点第 6 行在第 5 行起的一段里：内容从第 5 行段首开始，第一、二段边界不劈开
    expect(contentOf(env).startsWith("第二段乙行五。")).toBe(true);
    expect(contentOf(env)).toContain("第三段丙带尾标。");
    expect(contentOf(env)).not.toContain("首段内容甲。");
    expect(textOf(env)).toContain("from the beginning of the content");
    expect(textOf(env)).toContain("the section start through line 4 was omitted");
  });

  it("CRLF 文档中点入场：段间隔 \\r\\n\\r\\n 命中段首，截头 notice 照常声明（2026-10-06 P0-3 修复）", async () => {
    const { client } = await setup();
    const env = await section(client, { path: CRLF_DOC, section_line: 1, start_from_line: 6 });
    expect(env.structure_level).toBe("full");
    expect(contentOf(env).startsWith("第二段乙行五。")).toBe(true);
    expect(contentOf(env)).not.toContain("首段内容甲。");
    expect(textOf(env)).toContain("from the beginning of the content");
    expect(textOf(env)).toContain("the section start through line 4 was omitted");
  });

  it("落点在节首（标题行）：无截头，不加截头 notice", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 1 });
    expect(contentOf(env).startsWith("# 大节")).toBe(true);
    expect(textOf(env)).not.toContain("from the beginning of the content");
  });

  it("落点在首个正文段：段首回退同样适用——标题行属未交付头侧，notice 如实报出", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 3 });
    expect(contentOf(env).startsWith("首段内容甲。")).toBe(true);
    expect(contentOf(env)).not.toContain("# 大节");
    expect(textOf(env)).toContain("the section start through line 2 was omitted");
  });

  it("落出本节范围：in-band 失败响应包装，不给正文", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 100 });
    expect(env.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    expect(env.payload).toBeNull();
    expect(env.error).toContain("is outside");
    expect(env.error).toContain("1-14");
  });

  it("落进子节：从头给本节 + notice 指明落在哪个子节 + hint 递那一节的定位凭据", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 11 });
    expect(env.structure_level).toBe("full");
    // 未截头：本节从第 1 行完整给
    expect(contentOf(env).startsWith("# 大节")).toBe(true);
    expect(contentOf(env)).toContain("首段内容甲。");
    expect(textOf(env)).toContain('falls in child section "子节A"');
    expect(textOf(env)).toContain("10-12");
    // hint 递子节A 的可抄定位凭据（section_line=10），且真的能调
    const hint = (env.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section(section_line=10,"));
    expect(hint).toBeDefined();
    expect(hint).toContain("path");
  });

  it("落点行是空行：notice 明说「是空行，其后第 N 行起才是下一段」（2026-10-06 台账 P2-11 措辞）", async () => {
    const { client } = await setup();
    // 第 4 行是首段与第二段之间的空行：段首回退到其后第 5 行起的第二段
    const env = await section(client, { section_line: 1, start_from_line: 4 });
    expect(contentOf(env).startsWith("第二段乙行五。")).toBe(true);
    expect(contentOf(env)).not.toContain("首段内容甲。");
    expect(textOf(env)).toContain("is a blank line");
    expect(textOf(env)).toContain("the next paragraph starts at line 5");
    expect(textOf(env)).toContain("the section start through line 4 was omitted");
  });

  it("落进子节且本节同时截断：子节定位凭据 hint 不被续读 hint 挤掉（2026-10-06 台账 P2-10）", async () => {
    const { client } = await setup();
    // 末尾换行使空行 125 被子节X 吸收：巨节 1-125、子节X 123-125
    const env = await section(client, { path: GIANT_DOC, section_line: 1, start_from_line: 124 });
    expect(env.structure_level).toBe("full");
    expect((env.payload as { truncated: boolean }).truncated).toBe(true);
    expect(textOf(env)).toContain('falls in child section "子节X"');
    const hints = env.next_actions_hint ?? [];
    // 续读 hint 与子节定位凭据同时在（修复前 truncated 分支优先，notice 说的「用 hint」指空）
    expect(hints.some((h) => h.startsWith("smart_read_section(section_line=1,") && h.includes("content_offset="))).toBe(
      true,
    );
    // 裁定 32 §6.2：子节定位凭据 hint 只印起始行（depth 默认 0），不再有 upto= 参数位
    expect(hints.some((h) => /^smart_read_section\(section_line=123, depth=0,/.test(h) && !h.includes("upto="))).toBe(
      true,
    );
  });

  it("与 content_offset 同给：以 content_offset 为准，notice 声明 start_from_line 未生效", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, start_from_line: 6, content_offset: 0 });
    expect(contentOf(env)).toContain("首段内容甲。");
    expect(textOf(env)).toContain("content_offset takes precedence");
    expect(textOf(env)).not.toContain("from the beginning of the content");
  });
});

describe("P4：文头零散行 start_from_line（2026-10-04）", () => {
  it("文头零散行穿线：preamble 直读同样接受 start_from_line，落出文头零散行走失败响应包装", async () => {
    const { client } = await setup();
    const env = await section(client, { path: PREAMBLE_DOC, section_line: 1, start_from_line: 3 });
    expect(env.structure_level).toBe("full");
    expect(contentOf(env).startsWith("散行第二段乙。")).toBe(true);
    expect(contentOf(env)).not.toContain("frontmatter 信息区第一段。");
    expect(textOf(env)).toContain("lines 1-2 were omitted");

    const out = await section(client, { path: PREAMBLE_DOC, section_line: 1, start_from_line: 5 });
    expect(out.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    expect(out.error).toContain("outside the preamble");
    expect(out.error).toContain("1-4");
  });

  it("文头零散行 offset 优先：start_from_line 与 content_offset 同给时以 offset 为准（2026-10-04 P4 审查补测）", async () => {
    const { client } = await setup();
    const env = await section(client, { path: PREAMBLE_DOC, section_line: 1, start_from_line: 3, content_offset: 0 });
    expect(env.structure_level).toBe("full");
    // offset 胜 ⇒ 从头给，frontmatter 信息区段必须在、截头 notice 不得出现
    expect(contentOf(env)).toContain("frontmatter 信息区第一段。");
    expect(textOf(env)).toContain("content_offset takes precedence");
    expect(textOf(env)).not.toContain("were omitted");
  });
});

describe("P4：depth 与中点入场组合", () => {
  it("depth=1 时中点入场：子节照常完整交付、不标 omitted", async () => {
    const { client } = await setup();
    const env = await section(client, { section_line: 1, depth: 1, start_from_line: 6 });
    const pl = env.payload as { truncated: boolean; children: Array<{ title: string; omitted: boolean }> };
    expect(pl.truncated).toBe(false);
    expect(contentOf(env)).toContain("子节A内容。");
    expect(contentOf(env)).toContain("子节B内容。");
    // 两个子节的起点都在截点之后（截的是本节直接内容的头侧），必须标 omitted=false
    expect(pl.children).toHaveLength(2);
    expect(pl.children.every((c) => !c.omitted)).toBe(true);
  });
});

describe("文头零散行双重量跨页恒定（2026-10-07 对抗复审 P2-1）", () => {
  it("巨文头零散行续读：page2 的 direct_bytes/subtree_bytes 与 page1 逐字相等", async () => {
    const { client } = await setup();
    const p1 = (await section(client, { path: BIG_PREAMBLE_DOC, section_line: 1 })).payload as {
      direct_bytes: number;
      subtree_bytes: number;
      truncated: boolean;
      next_content_offset: number | null;
    };
    expect(p1.truncated).toBe(true); // 前提：文头零散行确实超一跳预算、分了页
    const p2 = (
      await section(client, { path: BIG_PREAMBLE_DOC, section_line: 1, content_offset: p1.next_content_offset })
    ).payload as { direct_bytes: number; subtree_bytes: number };
    const fullBytes = Buffer.byteLength(
      [...Array.from({ length: 300 }, (_, i) => `散行第${i + 1}行${"填充文字".repeat(12)}`), ""].join("\n"),
      "utf8",
    );
    expect(p1.direct_bytes).toBe(fullBytes);
    expect(p1.subtree_bytes).toBe(fullBytes);
    expect(p2.direct_bytes).toBe(fullBytes);
    expect(p2.subtree_bytes).toBe(fullBytes);
  });
});
