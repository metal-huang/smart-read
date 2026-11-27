/**
 * search 命中行区域归属标注：真实 MCP 三工具端到端验收（DESIGN 20261116_search命中区域标注 §六）。
 *
 * 覆盖：
 * - frontmatter 命中其前印 `[frontmatter]`；正文前散行命中其前印 `[preamble]`；章节内命中维持锚点、无 `[section]`；
 * - frontmatter → preamble → 章节锚点的切换各自正确；
 * - 抄命中行 section_line 能读回该区域（回归：命中行仍是有效定位凭据）；
 * - CLI 与 MCP 的 results 文本逐字节一致（对照断言）。
 *
 * 真跑 MCP 三工具（outline / search / section）走完整协议链路，再用 CLI 子进程对照。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { runCliProcess } from "../helpers/cli.js";

/** 独占子目录：afterAll 整棵删 TMP，不连带清走平级套件 */
const TMP = fileURLToPath(new URL("../.tmp/search-region/", import.meta.url));
/** frontmatter(1-4) + 前置散行(5) + 章节(7-8) */
const REGION_DOC = join(TMP, "region.md");

/** 关键命中实文：查询词同时出现在 frontmatter、前置散行、章节正文 */
const REGION_MD = [
  "---", // 1
  "title: 样例", // 2
  "zqxy: 目标词在frontmatter里", // 3
  "---", // 4
  "intro 目标词 在正文前散行。", // 5
  "", // 6
  "# 第一节", // 7
  "正文里也有目标词。", // 8
].join("\n");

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

interface SearchPayload {
  total_hits: number;
  shown_hits: number;
  results: string;
}
const searchPayload = (e: Envelope): SearchPayload => e.payload as SearchPayload;

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(REGION_DOC, REGION_MD, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("真实 MCP：frontmatter/preamble/章节 三区标签", () => {
  it("查询命中三区：results 依次印 [frontmatter] / [preamble] / 章节锚点，命中行格式不变", async () => {
    const { client } = await setup();
    const envelope = await call(client, "smart_read_search", { path: REGION_DOC, query: "目标词" });
    const p = searchPayload(envelope);
    expect(p.total_hits).toBe(3);
    expect(p.shown_hits).toBe(3);
    expect(p.results).toBe(
      [
        "[frontmatter]",
        "3 exact: zqxy: 目标词在frontmatter里",
        "[preamble]",
        "5 exact: intro 目标词 在正文前散行。",
        "# 第一节 {7-8}",
        "8 exact: 正文里也有目标词。",
      ].join("\n"),
    );
    // 章节内命中不得出现 [section] 标签
    expect(p.results).not.toContain("[section]");
  });

  it("抄命中行 section_line=3 与 =5 都能读回不报查无（命中行仍是有效定位凭据）", async () => {
    const { client } = await setup();
    const ov = await call(client, "smart_read_outline", { path: REGION_DOC });
    const docVersion = ov.doc_version!;
    const responses = await Promise.all(
      [3, 5].map((line) =>
        call(client, "smart_read_section", { path: REGION_DOC, section_line: line, doc_version: docVersion }),
      ),
    );
    for (const rs of responses) {
      expect(rs.error).toBeUndefined();
      const rp = rs.payload as { content: string; section_path: string | null } & Record<string, unknown>;
      // 文头零散行直读整段前置区（frontmatter + 散行），不是章节
      expect(rp.content).toContain("目标词在frontmatter里");
      // 2026-11-27：section_id 已从 wire 移除；"不是章节"由 section_path 为 null 承担
      expect("section_id" in rp).toBe(false);
      expect(rp.section_path).toBeNull();
    }
  });
});

describe("CLI 与 MCP results 逐字节一致（区域标签一并进入文本）", () => {
  it("CLI --search stdout === MCP payload.results + 末尾一个换行", async () => {
    const { client } = await setup();
    const envelope = await call(client, "smart_read_search", { path: REGION_DOC, query: "目标词" });
    const results = searchPayload(envelope).results;
    const cli = await runCliProcess([REGION_DOC, "--search", "目标词"]);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toBe(`${results}\n`);
    // 逐字节（UTF-8）也相等——排除任何编码/换行形态差异
    expect(Buffer.from(cli.stdout, "utf8").equals(Buffer.from(`${results}\n`, "utf8"))).toBe(true);
  });
});
