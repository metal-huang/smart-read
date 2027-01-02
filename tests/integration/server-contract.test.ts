/**
 * B1-4：server 的 wire 契约文案与 schema 的独立钉子。
 * 期望全部在此硬编码（不看 CONFIG、不调用生产常量推导），tools/list 的字段、required、default、
 * 枚举/长度限制和 description 关键事实逐项对上；同时堵住已失效的 README §3 指针与笼统 case-insensitive 文案。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { handleSearch } from "../../src/router.js";

const TMP = fileURLToPath(new URL("../.tmp/server-contract/", import.meta.url));
const ABSENT_CONFIG = join(TMP, "absent-config.json");

interface PropSpec {
  name: string;
  type: string;
  defaultValue?: string | number | boolean;
  maxLength?: number;
  enumValues?: string[];
  facts: RegExp[];
}
interface ToolSpec {
  name: string;
  required: string[];
  toolFacts: RegExp[];
  props: PropSpec[];
}
interface WireProperty {
  type?: string;
  description?: string;
  default?: unknown;
  maxLength?: number;
  enum?: string[];
}
interface WireTool {
  name: string;
  description?: string;
  inputSchema: { type?: string; properties?: Record<string, WireProperty>; required?: string[] };
}

const SPECS: ToolSpec[] = [
  {
    name: "smart_read_outline",
    required: ["path"],
    toolFacts: [
      /For Markdown \(\.md\/\.markdown\) files of >=200 lines or >=8 KB \(or unknown size\)/,
      /token-efficient outline/,
      /include_hints=true/,
      /structure_level \(full\/paragraphs\/none/,
      /docs\/reference\.md#tool-contract/,
    ],
    props: [
      { name: "path", type: "string", facts: [/Absolute paths are used directly/, /client roots/, /server cwd/] },
      {
        name: "outline_from_line",
        type: "integer",
        facts: [/structure\.truncated=true/, /structure\.next_outline_from_line/, /doc_version/],
      },
      {
        name: "doc_version",
        type: "string",
        facts: [/Required with outline_from_line/, /verbatim/, /mismatch invalidates the cursor/],
      },
      {
        name: "frontmatter_raw",
        type: "boolean",
        defaultValue: false,
        facts: [/default false/, /4000 characters/, /200 code points/, /4096 UTF-8 bytes/],
      },
      { name: "include_hints", type: "boolean", defaultValue: false, facts: [/default false/, /teaching samples/] },
    ],
  },
  {
    name: "smart_read_section",
    required: ["doc_version", "path"],
    toolFacts: [
      /read just that section, not the whole file/,
      /preamble area verbatim/,
      /paginated with content_offset when oversized/,
      /docs\/reference\.md#tool-contract/,
    ],
    props: [
      { name: "heading", type: "string", maxLength: 2500, facts: [/ATX # prefix/, /2500 Unicode codepoints/] },
      { name: "section_line", type: "integer", facts: [/One-based source line/, /preamble area/] },
      { name: "doc_version", type: "string", facts: [/exactly "unverified"/, /still rejected/] },
      { name: "depth", type: "integer", defaultValue: 0, facts: [/from 0 to 6/, /default is 0/, /omitted=true/] },
      { name: "content_offset", type: "integer", facts: [/next_content_offset verbatim/, /content_offset wins/] },
      { name: "start_from_line", type: "integer", facts: [/paragraph/, /content_offset takes precedence/] },
      { name: "path", type: "string", facts: [/Absolute paths are used directly/, /client roots/] },
    ],
  },
  {
    name: "smart_read_search",
    required: ["query", "path"],
    toolFacts: [
      /single Markdown document/,
      /Term matching is case-insensitive by default; regex mode follows its flags\./,
      /Use context=N for ±N lines \(max 50\)/,
      /docs\/reference\.md#tool-contract/,
    ],
    props: [
      {
        name: "query",
        type: "string",
        maxLength: 1000,
        facts: [
          /from 1 to 1000 Unicode codepoints/,
          /case-insensitive by default/,
          /Regex mode ignores case_sensitive/,
        ],
      },
      { name: "path", type: "string", facts: [/single Markdown document/, /client roots/] },
      { name: "limit", type: "integer", facts: [/from 1 to 100/, /default is 20/, /capped at 100/] },
      { name: "context", type: "integer", facts: [/from 0 to 50/, /default is 0/] },
      {
        name: "case_sensitive",
        type: "boolean",
        defaultValue: false,
        facts: [/default false/, /exact case/, /fuzzy fallback is disabled/, /regex mode follows the pattern flags/],
      },
      {
        name: "rank",
        type: "string",
        enumValues: ["bm25", "structure"],
        facts: [/bm25/, /structure/, /any other value is rejected/i],
      },
    ],
  },
];

let tools: WireTool[] = [];
let instructions = "";

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
  const client = new Client({ name: "server-contract", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  tools = (await client.listTools()).tools;
  instructions = client.getInstructions() ?? "";
  await client.close();
  await server.close();
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("B1-4 server 契约：独立硬编码的 schema 事实", () => {
  it("三工具名称、required 与属性顺序逐项一致", () => {
    expect(tools.map((t) => t.name)).toEqual(SPECS.map((s) => s.name));
    for (const spec of SPECS) {
      const tool = tools.find((t) => t.name === spec.name)!;
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.required).toEqual(spec.required);
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(spec.props.map((p) => p.name));
    }
  });

  it("每个属性的 type/default/maxLength/enum 与独立期望一致", () => {
    for (const spec of SPECS) {
      const props = tools.find((t) => t.name === spec.name)!.inputSchema.properties!;
      for (const expected of spec.props) {
        const actual = props[expected.name];
        expect(actual.type, `${spec.name}.${expected.name}.type`).toBe(expected.type);
        if (expected.defaultValue === undefined) expect("default" in actual).toBe(false);
        else expect(actual.default).toBe(expected.defaultValue);
        if (expected.maxLength === undefined) expect("maxLength" in actual).toBe(false);
        else expect(actual.maxLength).toBe(expected.maxLength);
        if (expected.enumValues === undefined) expect("enum" in actual).toBe(false);
        else expect(actual.enum).toEqual(expected.enumValues);
        expect(actual.description, `${spec.name}.${expected.name} 无 description`).toBeTruthy();
      }
    }
  });

  it("工具级与每个参数 description 都承载对应关键事实", () => {
    for (const spec of SPECS) {
      const tool = tools.find((t) => t.name === spec.name)!;
      expect(tool.description, `${spec.name} 无 description`).toBeTruthy();
      for (const fact of spec.toolFacts) expect(tool.description, `${spec.name} 缺 ${fact}`).toMatch(fact);
      const props = tool.inputSchema.properties!;
      for (const expected of spec.props) {
        for (const fact of expected.facts) expect(props[expected.name].description).toMatch(fact);
      }
    }
  });

  it("所有 wire 文案不再指向不存在的 README §3，也不再笼统宣称 Case-insensitive", () => {
    const all = [instructions, ...tools.map((t) => t.description ?? "")];
    for (const text of all) {
      expect(text).not.toContain("README §3");
      expect(text).not.toMatch(/Case-insensitive, fully offline/);
    }
    for (const tool of tools) expect(tool.description).toContain("docs/reference.md#tool-contract");
    expect(instructions).toContain("Term matching is case-insensitive by default; regex mode follows its flags.");
    expect(instructions).toContain("smart_read_search: structure-aware in-document search");
  });

  it("正则模式的大小写只看 flags，不看 case_sensitive", async () => {
    const doc = join(TMP, "regex-case.md");
    writeFileSync(doc, "# R\n\nFOO only\n", "utf8");
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const bare = await handleSearch({ path: doc, query: "/foo/", case_sensitive: false }, rt);
    const flagged = await handleSearch({ path: doc, query: "/foo/i", case_sensitive: true }, rt);
    expect((bare.payload as { total_hits: number }).total_hits).toBe(0);
    expect((flagged.payload as { total_hits: number }).total_hits).toBe(1);
  });
});
