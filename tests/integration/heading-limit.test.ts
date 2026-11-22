/**
 * heading 入参的 Unicode 码位上限（DESIGN 20261111）。
 * 协议边界与既有定位行为分开断言：合法的陌生标题落到业务查无，超限标题必须在读文档前走 -32602。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineLine } from "../../src/pipeline/outlineRender.js";
import { outlineEntries } from "../../tools/csv.js";

const FIXTURE = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));
const TMP = fileURLToPath(new URL("../.tmp/heading-limit/", import.meta.url));
const ABSENT_CONFIG = join(TMP, "absent-config.json");
const LONG_DOC = join(TMP, "long-heading.md");
const LONG_TITLE = `超长标题${"字".repeat(CONFIG.outlineLineMaxChars + 600)}结尾`;

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(
    LONG_DOC,
    `# 头部\n引子。\n\n## ${LONG_TITLE}\n${"alpha beta gamma delta epsilon ".repeat(20)}\n`,
    "utf8",
  );
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
  const client = new Client({ name: "heading-limit-test", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: "smart_read_outline" | "smart_read_section", args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

async function sectionArgs(client: Client, heading?: string) {
  const outline = await call(client, "smart_read_outline", { path: FIXTURE });
  return { path: FIXTURE, doc_version: outline.doc_version!, ...(heading === undefined ? {} : { heading }) };
}

describe("smart_read_section.heading Unicode 码位上限", () => {
  it("2500 个普通码位与 2500 个 astral 字符都通过参数校验（后者为 5000 个 UTF-16 码元）", async () => {
    const { client } = await setup();
    const headings = ["题".repeat(CONFIG.headingMaxChars), "😀".repeat(CONFIG.headingMaxChars)];
    const responses = await Promise.all(
      headings.map(async (heading) => {
        expect(Array.from(heading)).toHaveLength(CONFIG.headingMaxChars);
        return call(client, "smart_read_section", await sectionArgs(client, heading));
      }),
    );
    for (const response of responses) {
      // 标题不存在是业务查无；能拿到这个包装就证明没有被参数层误拒。
      expect(response.structure_level).toBe("full");
      expect(response.error).toBeTruthy();
    }
    expect("😀".repeat(CONFIG.headingMaxChars).length).toBe(CONFIG.headingMaxChars * 2);
  });

  it("2501 个普通码位与 astral 字符均走 -32602，并教目录显示形态或 section_line", async () => {
    const { client } = await setup();
    const headings = ["题".repeat(CONFIG.headingMaxChars + 1), "😀".repeat(CONFIG.headingMaxChars + 1)];
    const errors = await Promise.all(
      headings.map(async (heading) =>
        client
          .callTool({ name: "smart_read_section", arguments: await sectionArgs(client, heading) })
          .catch((e: unknown) => e),
      ),
    );
    for (const err of errors) {
      expect(err).toBeInstanceOf(Error);
      expect((err as { code?: number }).code).toBe(-32602);
      for (const text of ["heading", "2500", "Unicode codepoints", "section_line"]) {
        expect((err as Error).message).toContain(text);
      }
    }
  });

  it("空串仍是用法错误；省略 heading、只给 section_line 的旧行为不变", async () => {
    const { client } = await setup();
    const empty = await client
      .callTool({ name: "smart_read_section", arguments: await sectionArgs(client, "") })
      .catch((e: unknown) => e);
    expect((empty as { code?: number }).code).toBe(-32602);
    expect((empty as Error).message).toContain("heading must not be empty");

    const args = await sectionArgs(client);
    const response = await call(client, "smart_read_section", { ...args, section_line: 1 });
    expect(response.error).toBeUndefined();
    expect((response.payload as { line_range: [number, number] }).line_range[0]).toBe(1);
  });
});

describe("heading 与目录显示凭据的兼容性", () => {
  it("tools/list 的 maxLength 与 CONFIG 同源，description 写明上限和合法替代凭据", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const section = tools.find((tool) => tool.name === "smart_read_section")!;
    const heading = (section.inputSchema.properties as Record<string, { maxLength?: number; description?: string }>)
      .heading;
    expect(CONFIG.headingMaxChars).toBe(2500);
    expect(heading.maxLength).toBe(CONFIG.headingMaxChars);
    expect(heading.description).toContain(`at most ${CONFIG.headingMaxChars} Unicode codepoints`);
    expect(heading.description).toContain("truncated display form or section_line");
  });

  it("DESIGN 最大目录构成恰为 2182 码位，低于 2500 且通过参数校验", async () => {
    const suffix = `...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`;
    const trailer = " {9999999-9999999 9999999 9999999}";
    const tags = Array.from({ length: CONFIG.searchTagsMax }, (_, i) =>
      String.fromCharCode(97 + i).repeat(CONFIG.searchTagChars),
    );
    const tagsText = ` [${tags.join(", ")}]`;
    expect(Array.from(suffix)).toHaveLength(37);
    expect(Array.from(trailer)).toHaveLength(34);
    expect(Array.from(tagsText)).toHaveLength(111);

    // 直接走真实渲染器，避免手拼一条与现行格式无关的“最大行”。
    const maximal = outlineLine({
      section_id: "s-max",
      title: `## ${"题".repeat(CONFIG.outlineLineMaxChars)}`,
      level: 2,
      line_range: [9_999_999, 9_999_999],
      size_bytes: 9_999_999,
      summary_preview: "",
      preview_line: 0,
      children_count: 9_999_999,
      title_ordinal: 1,
      tags,
    });
    expect(maximal).toBe(`${`## ${"题".repeat(CONFIG.outlineLineMaxChars - 3)}`}${suffix}${trailer}${tagsText}`);
    expect(Array.from(maximal)).toHaveLength(2182);
    expect(Array.from(maximal).length).toBeLessThan(CONFIG.headingMaxChars);

    const { client } = await setup();
    const response = await call(client, "smart_read_section", await sectionArgs(client, maximal));
    expect(response.error).toBeTruthy(); // 陌生标题落业务查无，不是协议拒绝。
  });

  it("真实 2500+ 码位标题的 outline 整行（截断后缀 + 尾注 + tags）原样回传仍定位成功", async () => {
    expect(Array.from(LONG_TITLE).length).toBeGreaterThan(CONFIG.headingMaxChars);
    const { client } = await setup();
    const outline = await call(client, "smart_read_outline", { path: LONG_DOC });
    const structure = (outline.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;
    const displayed = structure.outline!.split("\n").find((line) => line.includes("超长标题"))!;
    expect(displayed).toContain(`...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`);
    expect(Array.from(displayed).length).toBeLessThan(CONFIG.headingMaxChars);

    const target = outlineEntries(structure).find((entry) => entry.title.includes("超长标题"))!;
    expect([...target.tags].sort()).toEqual(["alpha", "beta", "delta", "epsilon", "gamma"]);
    const response = await call(client, "smart_read_section", {
      path: LONG_DOC,
      doc_version: outline.doc_version!,
      heading: displayed,
    });
    expect(response.error).toBeUndefined();
    expect((response.payload as { line_range: [number, number] }).line_range).toEqual(target.line_range);
  });
});
