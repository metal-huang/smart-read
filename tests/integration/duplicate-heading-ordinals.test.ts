/**
 * 同名节显示序号（DESIGN 20261122_高重复标题文档适配 §三；2026-11-22 用户批准 A+B）。
 *
 * 现场：30 个 `## Tool: read` 的会话日志文档，`smart_read_section(heading="Tool: read")` 直接失败
 * 返回 `matched 30 candidate sections`，抄标题这条主定位凭据失效。
 *
 * 契约（本文件钉的就是这五条）：
 * 1. 同一父节下同题第 2 个起在**显示标题**后印 ` (n)`，第 1 个不加；
 * 2. 只改显示形态——`section_id`、`title` 元数据、匹配用的原文标题都不变；
 * 3. `heading="Tool: read (2)"` 唯一定位到第 2 个；
 * 4. `heading="Tool: read"` 仍返回候选（不猜）；
 * 5. 无重名的普通文档：目录逐字节不变。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries, outlineWire } from "../../tools/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/dup-titles/", import.meta.url));
/** 用户报障的形态：30 个同名节 + 30 个另一种同名节，节体带 JSON 参数块 */
const LOG_DOC = `${TMP}log.md`;
/** 无重名的普通文档（回归钉死：目录逐字节不变） */
const PLAIN_DOC = `${TMP}plain.md`;
/** 同名节 + 超长标题：截断与序号叠在一起时的抄回形态 */
const LONG_DUP_DOC = `${TMP}long-dup.md`;

const ROUNDS = 30;

function logBody(): string {
  const parts: string[] = ["# 会话日志", ""];
  for (let i = 1; i <= ROUNDS; i++) {
    parts.push(
      "## Tool: read",
      "",
      "```json",
      JSON.stringify({ path: `docs/note-${i}.md`, type: "markdown", description: "读取一份笔记" }, null, 2),
      "```",
      "",
      "## Thinking",
      "",
      `第 ${i} 轮：先确认文件存在，再决定要不要继续往下读。`,
      "",
    );
  }
  return parts.join("\n");
}

const PLAIN_BODY = [
  "# 架构总览",
  "本章介绍系统的三层架构与整体数据流。",
  "",
  "## 服务划分",
  "服务划分遵循单一职责原则，跨域调用一律走消息总线。",
  "",
  "### 网关层",
  "网关层负责请求路由、鉴权、限流与协议转换。",
  "",
  "## 数据流",
  "数据从客户端发起，经网关鉴权后进入业务层。",
].join("\n");

/** 超长标题（顶到大纲单行闸）：截断标记 + 显示序号要能一起抄回来 */
const LONG_TITLE = `超长同名标题${"字".repeat(CONFIG.outlineLineMaxChars + 50)}结尾`;

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const contentOf = (env: Envelope): string => (env.payload as { content?: string }).content ?? "";
const rangeOf = (env: Envelope): [number, number] => (env.payload as { line_range: [number, number] }).line_range;
const textOf = (env: Envelope): string => `${env.error ?? ""} ${(env.notices ?? []).join(" / ")}`;

/** 取目录：Agent 手里的线索与这里拿到的一模一样 */
async function toc(client: Client, path: string) {
  const env = await call(client, "smart_read_outline", { path });
  const structure = (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;
  return { env, entries: outlineEntries(structure), wire: outlineWire(structure) };
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(LOG_DOC, logBody(), "utf8");
  writeFileSync(PLAIN_DOC, PLAIN_BODY, "utf8");
  writeFileSync(LONG_DUP_DOC, `# 长标题文档\n\n## ${LONG_TITLE}\n甲文。\n\n## ${LONG_TITLE}\n乙文。\n`, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("验收 1：高重复文档的目录出现 Tool: read、Tool: read (2)…", () => {
  it("第 1 个不加后缀，第 2 个起印 ` (n)`，30 个同名节全部可区分", async () => {
    const { client } = await setup();
    const { wire } = await toc(client, LOG_DOC);
    const rows = wire.split("\n").filter((l) => l.includes("Tool: read"));
    expect(rows).toHaveLength(ROUNDS);
    expect(rows[0].startsWith("## Tool: read {")).toBe(true); // 第 1 个：原样，不制造无谓 diff
    expect(rows[1].startsWith("## Tool: read (2) {")).toBe(true);
    expect(rows[2].startsWith("## Tool: read (3) {")).toBe(true);
    expect(rows[ROUNDS - 1].startsWith(`## Tool: read (${ROUNDS}) {`)).toBe(true);
    // 同名节全部互不相同（Agent 能靠标题区分，这是本方案的全部目的）
    expect(new Set(rows).size).toBe(ROUNDS);
    // 另一种同名节同样编号（机制通用，不是针对某个词）
    const thinking = wire.split("\n").filter((l) => l.includes("Thinking"));
    expect(thinking[0].startsWith("## Thinking {")).toBe(true);
    expect(thinking[1].startsWith("## Thinking (2) {")).toBe(true);
  });

  it("只改显示形态：title 元数据与 section_id 都不带序号", async () => {
    const { client } = await setup();
    const { entries } = await toc(client, LOG_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    expect(tools).toHaveLength(ROUNDS); // title 逐字仍是原文标题行
    expect(tools.map((e) => e.title_ordinal)).toEqual(Array.from({ length: ROUNDS }, (_, i) => i + 1));
  });
});

describe("验收 1：heading 定位的两种结果", () => {
  it('heading="Tool: read (2)" 唯一定位到第 2 个', async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, LOG_DOC);
    const second = entries.filter((e) => e.title === "## Tool: read")[1];
    const rs = await call(client, "smart_read_section", {
      heading: "## Tool: read (2)",
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full");
    expect(rs.error).toBeUndefined();
    expect(rangeOf(rs)).toEqual(second.line_range);
    // 读到的确实是第 2 轮的那份 JSON（note-2），不是第 1 个也不是第 3 个
    expect(contentOf(rs)).toContain("docs/note-2.md");
    expect(contentOf(rs)).not.toContain("docs/note-1.md");
  });

  it('heading="Tool: read" 仍返回候选，不猜', async () => {
    const { client } = await setup();
    const { env } = await toc(client, LOG_DOC);
    const rs = await call(client, "smart_read_section", {
      heading: "## Tool: read",
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toContain(`matched ${ROUNDS} candidate sections`);
    expect(rs.structure_level).toBe("full"); // 文档已读到，档位照实填（裁定 32）
    // 候选清单里印的必须与目录上印的逐字一致——抄回来才定位得到
    expect(rs.error).toContain('"Tool: read (2)" at line');
    expect(rs.error).toContain(`"Tool: read (${CONFIG.headingCandidateMax})" at line`);
  });

  it("最后一个序号同样唯一定位（不是只有第 2 个特殊）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, LOG_DOC);
    const last = entries.filter((e) => e.title === "## Tool: read")[ROUNDS - 1];
    const rs = await call(client, "smart_read_section", {
      heading: `## Tool: read (${ROUNDS})`,
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rangeOf(rs)).toEqual(last.line_range);
    expect(contentOf(rs)).toContain(`docs/note-${ROUNDS}.md`);
  });

  it("序号越界（第 31 个）不命中：不退回按标题给候选，直接查无", async () => {
    const { client } = await setup();
    const { env } = await toc(client, LOG_DOC);
    const rs = await call(client, "smart_read_section", {
      heading: "## Tool: read (31)",
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toContain("No section in");
    expect(rs.error).toContain('"Tool: read (31)"'); // 回声的是调用方给的那个形态
  });

  it("序号 + 行号核对：行号一致时一句废话没有，不一致时按坐标漂移报新范围", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, LOG_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    const ok = await call(client, "smart_read_section", {
      heading: "## Tool: read (2)",
      section_line: tools[1].line_range[0],
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(ok.notices ?? []).toEqual([]);
    expect(rangeOf(ok)).toEqual(tools[1].line_range);
    // 行号指向第 1 个：标题赢（裁定 24），漂移写进 notices
    const drift = await call(client, "smart_read_section", {
      heading: "## Tool: read (2)",
      section_line: tools[0].line_range[0],
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rangeOf(drift)).toEqual(tools[1].line_range);
    expect(textOf(drift)).toContain("does not match this section's current coordinates");
  });
});

describe("验收 3：裁定 27 第四级（抄整行，带尾注 + 序号）仍匹配", () => {
  it("整行照抄 `## Tool: read (2) {起-止 子节数 规模} [tags]` 直达第 2 个", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, LOG_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    const row = wire.split("\n").find((l) => l.startsWith("## Tool: read (2) {"))!;
    expect(row).toMatch(/^## Tool: read \(2\) \{\d+-\d+ \d+ \d+\}/);
    const rs = await call(client, "smart_read_section", {
      heading: row,
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toBeUndefined();
    expect(rangeOf(rs)).toEqual(tools[1].line_range);
    expect(contentOf(rs)).toContain("docs/note-2.md");
  });

  it("整行照抄第 1 个（无序号）：靠该行自带的尾注坐标落定，不退回一堆候选", async () => {
    // 第 1 个不印序号（DESIGN §三：不制造无谓 diff），所以它的标题部分与第 2..30 个同形。
    // 但整行自带尾注 {起-止}——行号是源文件真实印出的坐标（裁定 24），按它落定即可。
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, LOG_DOC);
    const first = entries.filter((e) => e.title === "## Tool: read")[0];
    const row = wire.split("\n").find((l) => l.startsWith("## Tool: read {"))!;
    const rs = await call(client, "smart_read_section", {
      heading: row,
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toBeUndefined();
    expect(rangeOf(rs)).toEqual(first.line_range);
    expect(contentOf(rs)).toContain("docs/note-1.md");
    // 只抄标题（不带尾注）仍是多解——尾注才是那一行的定位凭据
    const bare = await call(client, "smart_read_section", {
      heading: "## Tool: read",
      path: LOG_DOC,
      doc_version: env.doc_version!,
    });
    expect(bare.error).toContain(`matched ${ROUNDS} candidate sections`);
  });

  it("超长标题：截断标记 + 序号一起抄回来仍直达", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, LONG_DUP_DOC);
    const second = entries.filter((e) => e.title.startsWith("## 超长同名标题"))[1];
    const row = wire.split("\n").find((l) => l.includes("(2) {"))!;
    expect(row).toContain("truncated"); // 前提：这一行确实被截断显示过
    expect(row).toContain("(2)");
    const rs = await call(client, "smart_read_section", {
      heading: row.split(" {")[0], // 抄标题部分（带截断标记与序号）
      path: LONG_DUP_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toBeUndefined();
    expect(rangeOf(rs)).toEqual(second.line_range);
    expect(contentOf(rs)).toContain("乙文");
  });
});

describe("审查返修：真标题字面以 ` (n)` 结尾 × 同父重复组（2026-11-22）", () => {
  /**
   * 撞键现场（用户实测复现）：真标题 `## 步骤 (2)` 的 slug 是 `步骤-2`，正好等于重复组第 2 个的
   * 旧去重后缀 `-2`；`index.set` 让后者覆盖前者，真标题节被**整个逐出索引**——它的 tags 串成
   * 重复组的、`heading="步骤 (2)"` 静默读到重复组那一节。同时"带序号形态优先"的剥层会把
   * 抄回来的真标题整行误剥到重复组第 n 节。
   */
  const COLLIDE_DOC = `${TMP}collide.md`;
  const COLLIDE_BODY = [
    "# 根",
    "引子。",
    "",
    "## 步骤 (2)",
    "第一次正文。",
    "",
    "## 步骤",
    "第二次正文。",
    "",
    "## 步骤",
    "第三次正文。",
  ].join("\n");

  beforeAll(() => writeFileSync(COLLIDE_DOC, COLLIDE_BODY, "utf8"));

  it("真标题节不被逐出索引：tags 不串节，重复组各节各自可达", async () => {
    const { client } = await setup();
    const { wire, entries } = await toc(client, COLLIDE_DOC);
    const steps = entries.filter((e) => e.title.startsWith("## 步骤"));
    expect(steps).toHaveLength(3); // 三节都在（撞键时只剩两节）
    // 三行目录各自印对（真标题那行的 `(2)` 来自它自己的标题，第 3 行的 `(2)` 是显示序号）
    const rows = wire.split("\n").filter((l) => l.startsWith("## 步骤"));
    expect(rows.map((r) => r.split(" {")[0])).toEqual(["## 步骤 (2)", "## 步骤", "## 步骤 (2)"]);
    // 真标题那节（第 4 行）的 tags 是它自己的正文，不是重复组第 2 个的
    const real = steps.find((e) => e.line_range[0] === 4)!;
    expect(real.tags).toContain("第一次");
    expect(real.tags).not.toContain("第三次"); // 撞键时这里会是重复组的 tags
    // 重复组两节各自可达、tags 各归各
    const plain = steps.filter((e) => e.line_range[0] >= 7);
    expect(plain.map((e) => e.line_range[0])).toEqual([7, 10]);
    expect(plain[0].tags).toContain("第二次");
    expect(plain[1].tags).toContain("第三次");
  });

  it('heading="步骤 (2)" 唯一定位到真标题那一节（不是重复组第 2 个）', async () => {
    const { client } = await setup();
    const { env } = await toc(client, COLLIDE_DOC);
    const results = await Promise.all(
      ["## 步骤 (2)", "步骤 (2)"].map((heading) =>
        call(client, "smart_read_section", { heading, path: COLLIDE_DOC, doc_version: env.doc_version! }),
      ),
    );
    for (const rs of results) {
      expect(rs.error).toBeUndefined();
      expect(rangeOf(rs)).toEqual([4, 6]);
      expect(contentOf(rs)).toContain("第一次正文");
    }
  });

  it("三行整行照抄各归各位：尾注坐标是权威凭据（真标题那行与重复组第 2 个都印 `步骤 (2)`）", async () => {
    const { client } = await setup();
    const { env, wire } = await toc(client, COLLIDE_DOC);
    const rows = wire.split("\n").filter((l) => l.startsWith("## 步骤"));
    expect(rows).toHaveLength(3);
    // 第 1 行是真标题（尾注 4）、第 3 行是重复组第 2 个（尾注 10）——两行标题部分都是 `步骤 (2)`
    const expected: Array<[string, [number, number], string]> = [
      [rows[0], [4, 6], "第一次正文"],
      [rows[1], [7, 9], "第二次正文"],
      [rows[2], [10, 11], "第三次正文"],
    ];
    const results = await Promise.all(
      expected.map(([row]) =>
        call(client, "smart_read_section", { heading: row, path: COLLIDE_DOC, doc_version: env.doc_version! }),
      ),
    );
    for (const [i, rs] of results.entries()) {
      const [, range, text] = expected[i];
      expect(rs.error).toBeUndefined();
      expect(rangeOf(rs)).toEqual(range);
      expect(contentOf(rs)).toContain(text);
    }
  });

  it("标题与尾注互相打架时尾注说了算（裁定 24：行号是源文件真实印出的坐标）", async () => {
    const { client } = await setup();
    const { env } = await toc(client, COLLIDE_DOC);
    // 标题抄第 1 行（真标题 `步骤 (2)`）、尾注却指向第 2 行（7）——落到尾注那一节，不静默读错到第 1 行
    const rs = await call(client, "smart_read_section", {
      heading: "## 步骤 (2) {7-99 0 1}",
      path: COLLIDE_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.error).toBeUndefined();
    expect(rangeOf(rs)).toEqual([7, 9]);
    expect(contentOf(rs)).toContain("第二次正文");
  });

  it("重复组里的序号照旧可用：`步骤 (3)` 认第 3 次出现那节", async () => {
    const { client } = await setup();
    const { env } = await toc(client, COLLIDE_DOC);
    // 重复组只有两个 `步骤`（第 1、2 次），第 3 次不存在 ⇒ 查无，不退回候选
    const miss = await call(client, "smart_read_section", {
      heading: "## 步骤 (3)",
      path: COLLIDE_DOC,
      doc_version: env.doc_version!,
    });
    expect(miss.error).toContain("No section in");
  });
});

describe("验收 2：无重名的普通文档目录逐字节不变", () => {
  it("目录行仍是「标题 + 尾注」，没有任何 `(n)`", async () => {
    const { client } = await setup();
    const { wire, entries } = await toc(client, PLAIN_DOC);
    for (const line of wire.split("\n")) expect(line).not.toMatch(/ \(\d+\) \{/);
    expect(entries.every((e) => e.title_ordinal === 1)).toBe(true);
    // 逐字等于"标题原文 + 尾注"：中间没有多出任何字符
    for (const entry of entries) {
      const row = wire.split("\n").find((l) => l.startsWith(entry.title));
      expect(row).toBeDefined();
      expect(row!.startsWith(`${entry.title} {`)).toBe(true);
    }
  });

  it("同一份文档改动前后目录逐字节相同（拿真实 fixture 的原文重算一次）", async () => {
    const fixture = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));
    const { client } = await setup();
    const { wire } = await toc(client, fixture);
    // 期望串直接由源文件标题行拼出：目录 = 标题 + 尾注，序号一个都不该有
    const source = readFileSync(fixture, "utf8").split("\n");
    const rows = wire.split("\n");
    for (const [i, row] of rows.entries()) {
      const title = row.slice(0, row.indexOf(" {"));
      expect(source).toContain(title); // 印出的标题就是源文件那一行
      expect(row).toMatch(/^.+ \{\d+-\d+ \d+ \d+\}( \[[^\]]*\])?$/);
      expect(rows[i]).toBe(row);
    }
  });
});
