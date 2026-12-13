/* eslint-disable max-lines -- 检索增强给 search 增加 rank 参数后，本文件的逐键参数契约涨到 501 行（仅超门槛 1 行），内容全是参数/描述断言 */
/**
 * S1–S8 冒烟矩阵（[M1 设计 §5.3](../../docs/design/20260914_DESIGN_M1骨架.md) +
 * [M2.5 设计 §9](../../docs/design/20260921_DESIGN_token经济与结构保真修订.md) 反转口径）：
 * InMemoryTransport 握手 + 三工具 schema 校验 + 失败路径。
 *
 * S2 旧口径「恰好 1 个工具 + 7 参数」、S8 旧口径「tools/list 长度 === 1」按裁定 9 反转：
 * S2 = 各工具独立 schema（必填各不同），S8 = 三工具集精确匹配、无多余工具（status 于 2026-09-27 裁定 26 删除）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fileURLToPath } from "node:url";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer, SERVER_INFO } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries } from "../../tools/csv.js";
import { forwardSlash } from "../helpers/paths.js";

const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const VERBATIM_FULL_TEXT_EXCEPTION =
  /Only skip this if the task requires verbatim full-text reading \(full translation, proofreading, audit\) — read the file directly\./i;
const TOOL_DESCRIPTION_CONTRACTS: Record<string, readonly RegExp[]> = {
  smart_read_outline: [
    /For multi-section or large Markdown \(\.md\/\.markdown\) files \(typically >200 lines or >8 KB\), use this BEFORE the built-in file reader\./i,
    /drill into only the sections you need via smart_read_section \(copy a line's heading or its start line\)/i,
    /For locating content without reading, use smart_read_search directly\./i,
    /Skip this and read the file directly for short files \(<200 lines \/ <8 KB\), non-Markdown files, or tasks requiring verbatim full-text reading \(full translation, proofreading, audit\)\./i,
    /path anchors the document \(anchors carry no document identity\)/i,
    /doc_version on continuation is the CAS stamp from the previous response \(verbatim; mismatch = call fails — re-fetch the outline/i,
  ],
  smart_read_section: [
    /When you have an anchor from smart_read_outline or smart_read_search \(a heading text or a line number\)/i,
    /use this to read just that section, not the whole file\./i,
    VERBATIM_FULL_TEXT_EXCEPTION,
    /path anchors the document \(anchors carry no document identity\)/i,
    /doc_version is the CAS stamp from the previous response \(verbatim; mismatch = call fails — re-fetch the outline\)/i,
    /Locate by heading \(verbatim from the outline line\) and\/or section_line \(the trailer's start number\)/i,
  ],
  smart_read_search: [
    /To locate content within a single Markdown document without reading it whole, use this BEFORE reading sections or the full file\./i,
    VERBATIM_FULL_TEXT_EXCEPTION,
    /A hit line is itself a valid anchor: pass it as section_line to smart_read_section \(same path \+ this response's doc_version, verbatim; mismatch = that call fails — re-fetch the outline\)/i,
    /Case-insensitive, fully offline, single-document scope \(cross-document search not in v1\)/i,
    /path anchors the document \(re-anchors on every call\)/i,
  ],
};
/** 三个工具的 path 参数契约逐字相同（roots / 多根 / 零命中 / cwd 回退）；抽成一份减少重复并守住 max-lines 预算 */
const PATH_PARAM_CONTRACT = [
  /one existing match is read/i,
  /multiple matches return candidates/i,
  /zero matches report the roots/i,
  /server cwd/i,
  /reported in notices/i,
] as const;
const PARAMETER_CONTRACTS: Record<string, Record<string, readonly RegExp[]>> = {
  smart_read_outline: {
    path: PATH_PARAM_CONTRACT,
    outline_from_line: [
      /one-based source line/i,
      /outline continuation/i,
      /structure\.truncated=true/i,
      /structure\.next_outline_from_line/i,
      /verbatim together with doc_version/i,
    ],
    doc_version: [/required with outline_from_line/i, /pass it verbatim/i, /mismatch invalidates the cursor/i],
    frontmatter_raw: [/optional boolean, default false/i, /omits raw/i, /still capped at 4000 characters/i],
    include_hints: [/optional boolean, default false/i, /omits the fixed teaching samples/i],
  },
  smart_read_section: {
    heading: [
      /exact text wins before looser matching/i,
      /shorter prefix may locate a truncated display title/i,
      /trailer-stripped forms match, retry the same matching levels/i,
      /ambiguous matches return candidates instead of guessing/i,
      /outline titles truncate at 2000 codepoints/i,
      /section title metadata at 200/i,
      /at most 2500 unicode codepoints/i,
      /truncated display form or section_line/i,
      /heading and\/or section_line/i,
      /heading locates and section_line cross-checks/i,
    ],
    section_line: [
      /one-based source line/i,
      /heading and\/or section_line/i,
      /section start and serves as a cross-check/i,
      /before the first heading select the preamble area/i,
    ],
    doc_version: [/real doc_version verbatim/i, /exactly "unverified"/i, /still rejected/i],
    depth: [
      /from 0 to 6/i,
      /default is 0/i,
      /0 returns only the section's direct content/i,
      /1 includes one subsection level/i,
      /higher values recurse further/i,
      /omitted=true/i,
    ],
    content_offset: [
      /truncated=true/i,
      /next_content_offset verbatim/i,
      /both content_offset and start_from_line/i,
      /content_offset wins/i,
    ],
    start_from_line: [
      /starts at that line's paragraph/i,
      /earlier direct content is omitted and reported in notices/i,
      /inside a subsection returns that subsection's anchor in notices/i,
      /outside the section fails/i,
      /content_offset takes precedence when both are provided/i,
    ],
    path: PATH_PARAM_CONTRACT,
  },
  smart_read_search: {
    query: [/from 1 to 1000 unicode codepoints/i, /case-insensitive by default/i, /empty result is not an error/i],
    path: PATH_PARAM_CONTRACT,
    limit: [
      /from 1 to 100/i,
      /default is 20/i,
      /larger values are capped at 100/i,
      /total_hits reports all hits/i,
      /shown_hits reports those returned/i,
    ],
    context: [/before and after each hit/i, /from 0 to 50/i, /default is 0/i, /larger values are capped at 50/i],
    case_sensitive: [
      /optional boolean, default false/i,
      /exact case/i,
      /spelling-variant fuzzy fallback is disabled/i,
      /zero hits return an empty list/i,
      /CJK has no case/i,
      /does not change context, limit, hit-line focusing/i,
    ],
    rank: [/optional ranking mode/i, /default/i, /bm25/i, /structure/i, /any other value is rejected/i],
  },
};

/**
 * 读真实 tools/list。工具级守 1500 UTF-16 码元与 1900 UTF-8 字节；参数级只计字节，不比 string.length。
 * 截断单位仍未证实，字节数执行 2026-11-13 起的 1900，不是新测到的截断点。缺 description 直接失败，不能当 0 字节。
 * 参数计数来自真实 schema。不断言某一条恰好多少字节，也不留第二份描述。空描述仍由非空断言拦住。
 */
function expectDescriptionBudgets(tools: Tool[]): void {
  const codeUnits = 1500;
  const bytes = 1900;
  expect(tools).toHaveLength(3);
  for (const tool of tools) {
    const description = tool.description;
    expect(typeof description, `${tool.name} 缺少 description`).toBe("string");
    const text = description as string;
    expect(
      text.length,
      `${tool.name} 的 description 长 ${text.length} 码元，超过预算 ${codeUnits}：工具级保留 1500 UTF-16 码元闸。涨破须先瘦身，或先拍板提高预算再改本断言`,
    ).toBeLessThanOrEqual(codeUnits);
    const toolBytes = Buffer.byteLength(text, "utf8");
    expect(
      toolBytes,
      `${tool.name} 的 description 占 ${toolBytes} UTF-8 字节，超过 ${bytes}：字节数执行 2026-11-13 起的 1900。1900 是拍板预算，不是已证实的客户端截断点；截断单位仍未证实。涨破必须瘦身`,
    ).toBeLessThanOrEqual(bytes);
  }
  let parameterCount = 0;
  for (const tool of tools) {
    const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
    expect(properties, `${tool.name} 缺少 inputSchema.properties`).toBeTruthy();
    for (const [parameter, schema] of Object.entries(properties)) {
      const description = schema.description;
      expect(typeof description, `${tool.name}.${parameter} 缺少 description，字节闸不能当成 0 字节放行`).toBe(
        "string",
      );
      const parameterBytes = Buffer.byteLength(description as string, "utf8");
      expect(
        parameterBytes,
        `${tool.name}.${parameter} 的 description 占 ${parameterBytes} UTF-8 字节，超过 ${bytes}：参数级只守 1900 UTF-8 字节，不比较码元。涨破必须瘦身`,
      ).toBeLessThanOrEqual(bytes);
      parameterCount++;
    }
  }
  expect(parameterCount).toBe(18);
}

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = `${FIXTURES}structured-3-levels.md`;
/** 缺陷 2（2026-10-06）：冒烟入口同样显式给不存在的配置路径——裸构造会读开发者本人的
 * ~/.smartread/config.json，开了遥测就往真实家目录写 fixture 流量 */
const ABSENT_CONFIG = join(fileURLToPath(new URL("../.tmp/handshake/", import.meta.url)), "absent-config.json");

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

async function callTool(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const outline = (client: Client, args: Record<string, unknown> = {}) =>
  callTool(client, "smart_read_outline", { path: STRUCTURED, ...args });

/** 协议层错误断言用：返回被捕获的异常而非抛出 */
async function expectProtocolError(client: Client, name: string, args: Record<string, unknown>, code: number) {
  const err = await client.callTool({ name, arguments: args }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as { code?: number }).code).toBe(code);
  return err as Error;
}

describe("S1 握手", () => {
  it("initialize 成功，serverInfo 与 capabilities 正确", async () => {
    const { client } = await setup();
    const info = client.getServerVersion();
    expect(info?.name).toBe(SERVER_INFO.name);
    expect(info?.version).toBe(SERVER_INFO.version);
    expect(client.getServerCapabilities()?.tools).toBeDefined();
  });

  it("InitializeResult 回带英文 instructions 的 outline-first 与工具分工契约，且不超过客户端截断帽", async () => {
    const { client } = await setup();
    // SDK 当前真实接口是 getInstructions()；它取的是 initialize 响应里的 instructions，不是本地常量。
    const instructions = client.getInstructions();
    expect(instructions).toBeTruthy();
    expect(instructions!.trim().length).toBeGreaterThan(0);
    expect(instructions).not.toMatch(CJK_PATTERN);
    expect(instructions!.length).toBeLessThanOrEqual(2048);
    // 只钉高辨识度契约句式，不复制附录 C 全文，避免测试成为第二份运行时文案真源。
    expect(instructions).toContain("SmartRead is the preferred way to read large or multi-section Markdown documents.");
    expect(instructions).toContain(
      "For multi-section or large .md/.markdown files (typically >200 lines or >8 KB), call smart_read_outline BEFORE the built-in file reader",
    );
    expect(instructions).toContain(
      "Use the built-in file reader directly for short files (<200 lines / <8 KB), non-Markdown files, or tasks requiring verbatim complete text",
    );
    expect(instructions).toContain("Otherwise outline first, then pay only for the sections you need");
    for (const name of ["smart_read_outline", "smart_read_section", "smart_read_search"]) {
      expect(instructions).toContain(`- ${name}:`);
    }
    expect(instructions).toContain("a {start-end children size} trailer and [tags]");
    expect(instructions).toContain("doc_version is the CAS stamp from the previous response");
    expect(instructions).toContain("Hit lines are valid anchors for smart_read_section drill-down.");
    expect(instructions).toContain("Case-insensitive, fully offline, single-document scope.");
  });
});

describe("S2 三工具各自独立 schema（裁定 9 反转旧「1 工具 7 参数」口径；裁定 26 删 status）", () => {
  it("三个工具的 name/required/properties 契约正确", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    const propsOf = (name: string) => Object.keys(byName[name].inputSchema.properties as object);
    const requiredOf = (name: string) => byName[name].inputSchema.required as string[];

    expect(requiredOf("smart_read_outline")).toEqual(["path"]);
    // 裁定 22⑤：续读游标改名换语义——就是源文件行号，从 1 数；裁定 30：续读时 doc_version 必填（首页发戳不收戳）；
    // 裁定 31：session_id 从 wire 删除（全面无状态化）
    const outlineProps = propsOf("smart_read_outline");
    expect(outlineProps).toEqual(["path", "outline_from_line", "doc_version", "frontmatter_raw", "include_hints"]);

    // 裁定 24：入口定位凭据是目录那一行本身（"heading 与 line 至少给一个"是跨字段规则，走 refine 而不是
    // required 列表）；2026-09-28 裁定 28：path 提为必填——焦点机制退役，缺 path 走 -32602 而非响应包装；
    // 2026-10-02 裁定 30：doc_version 提为必填（CAS 版本戳，不是定位凭证）
    expect(requiredOf("smart_read_section")).toEqual(["path", "doc_version"]);
    expect(propsOf("smart_read_section")).toEqual([
      "heading",
      "section_line",
      "doc_version",
      "depth",
      "content_offset",
      "start_from_line",
      "path",
    ]);
    expect(propsOf("smart_read_section")).not.toContain("section_id");

    // 裁定 28：search 的 path 同样必填（搜索范围就是 path 指定的这一份文档）
    expect(requiredOf("smart_read_search")).toEqual(["query", "path"]);
    // 批 B 裁定 1/2：limit 控制条数闸（默认/上限 100），context 给 grep 式前后文（默认 0）
    // 2026-11-18 检索增强：新增 rank（bm25|structure）排序模式
    expect(propsOf("smart_read_search")).toEqual(["query", "path", "limit", "context", "case_sensitive", "rank"]);
  });

  it("每个工具都有非空英文 description，且实质承载 WHEN、竞争指令与下钻契约", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool])) as Record<string, Tool>;
    expect(Object.keys(byName).sort()).toEqual(Object.keys(TOOL_DESCRIPTION_CONTRACTS).sort());

    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.description!.length).toBeGreaterThan(30);
      expect(tool.description).not.toMatch(CJK_PATTERN);
      // 关键句式而非整段快照：防短英文替换或删契约后假绿，又不维护第二份完整描述。
      for (const pattern of TOOL_DESCRIPTION_CONTRACTS[tool.name]) {
        expect(tool.description, `${tool.name} 未承接 ${String(pattern)}`).toMatch(pattern);
      }
    }
  });

  it("18 处参数 description 非空、无 CJK，并实质承载 A.4 填参契约", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool])) as Record<string, Tool>;
    expect(Object.keys(byName).sort()).toEqual(Object.keys(PARAMETER_CONTRACTS).sort());

    let checked = 0;
    for (const [toolName, parameters] of Object.entries(PARAMETER_CONTRACTS)) {
      const properties = byName[toolName].inputSchema.properties as Record<string, { description?: string }>;
      // 这份契约表既逐键驱动断言，也钉住参数个数与参数名，避免空转或漏测。
      expect(Object.keys(properties).sort()).toEqual(Object.keys(parameters).sort());
      for (const [parameter, contract] of Object.entries(parameters)) {
        const description = properties[parameter]?.description;
        expect(description, `${toolName}.${parameter} 缺少 description`).toBeTruthy();
        expect(description!.trim().length, `${toolName}.${parameter} description 不得为空白`).toBeGreaterThan(0);
        expect(description, `${toolName}.${parameter} 混入 CJK`).not.toMatch(CJK_PATTERN);
        for (const pattern of contract) {
          expect(description, `${toolName}.${parameter} 未承接 ${String(pattern)}`).toMatch(pattern);
        }
        checked++;
      }
    }
    expect(checked).toBe(18);
  });

  it("model-visible 的 children 与折叠预算值随 CONFIG 同步", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool])) as Record<string, Tool>;
    expect(byName.smart_read_outline.description).toContain(`fold below ${CONFIG.outlineFoldKeepLevels} levels`);
    expect(byName.smart_read_section.description).toContain(
      `capped at ${CONFIG.sectionChildrenMaxCount} entries, ${CONFIG.sectionChildrenMaxCodepoints} codepoints, or ${CONFIG.sectionChildrenMaxBytes} UTF-8 bytes`,
    );
    const depth = (byName.smart_read_section.inputSchema.properties as Record<string, { description: string }>).depth;
    expect(depth.description).toContain(
      `${CONFIG.sectionChildrenMaxCount}-entry, ${CONFIG.sectionChildrenMaxCodepoints}-codepoint, and ${CONFIG.sectionChildrenMaxBytes}-byte caps`,
    );
  });

  it("工具 description 守 1500 UTF-16 码元与 1900 UTF-8 字节，参数 description 只守 1900 UTF-8 字节", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expectDescriptionBudgets(tools);
  });
});

describe("S8 三工具集红线（裁定 9 反转旧「单工具」红线；2026-09-27 裁定 26 删 status）", () => {
  it("tools/list 恰为三个 smart_read_* 工具，无多余、无缺失", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(3);
    expect(tools.map((t) => t.name).sort()).toEqual(["smart_read_outline", "smart_read_search", "smart_read_section"]);
  });
});

describe("S3 未握手调用", () => {
  it("未连接就调用工具被拒绝", async () => {
    const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
    const client = new Client({ name: "test-client", version: "0.0.1" });
    // 不连接，直接调用
    await expect(client.callTool({ name: "smart_read_outline", arguments: { path: "x.md" } })).rejects.toThrow();
    void server;
  });
});

describe("S4 用法错误 → -32602（各工具按动作必填）", () => {
  it("outline 缺 path → -32602，错误信息含字段名", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(client, "smart_read_outline", {}, -32602);
    expect(err.message).toContain("path");
  });

  it("section 既不给标题也不给行号 → -32602（裁定 24：两者至少给一个）", async () => {
    const { client } = await setup();
    // 版本戳带上（否则 zod 对象层先报缺戳，refine 的 heading/line 规则轮不到跑）
    const stamp = (await outline(client)).doc_version!;
    const none = await expectProtocolError(
      client,
      "smart_read_section",
      { path: STRUCTURED, depth: 1, doc_version: stamp },
      -32602,
    );
    expect(none.message).toContain("heading");
    expect(none.message).toContain("line");
    // 裁定 30：缺 doc_version 同样是 -32602 用法错误，消息带教学（先调 outline/search 取戳）
    const noStamp = await expectProtocolError(
      client,
      "smart_read_section",
      { section_line: 3, path: STRUCTURED },
      -32602,
    );
    expect(noStamp.message).toContain("doc_version");
    expect(noStamp.message).toContain('exactly "unverified"');
    // 定位凭据 + 版本戳齐全的两种单定位凭据调用都不该再被拒
    const ov = await outline(client);
    await expect(
      client.callTool({
        name: "smart_read_section",
        arguments: { section_line: 3, path: STRUCTURED, doc_version: ov.doc_version },
      }),
    ).resolves.toBeTruthy();
    await expect(
      client.callTool({
        name: "smart_read_section",
        arguments: { heading: "任何", path: STRUCTURED, doc_version: ov.doc_version },
      }),
    ).resolves.toBeTruthy();
  });

  it("section/search 缺 path → -32602 用法错误，不是响应包装（2026-09-28 裁定 28：path 必填、焦点机制退役）", async () => {
    const { client } = await setup();
    const sec = await expectProtocolError(client, "smart_read_section", { section_line: 3 }, -32602);
    expect(sec.message).toContain("path");
    const sea = await expectProtocolError(client, "smart_read_search", { query: "架构" }, -32602);
    expect(sea.message).toContain("path");
    // 带上 path 的同一调用立即恢复为正常响应包装——它死在参数校验层，不死于业务层（裁定 30：版本戳也带上）
    const ov = await outline(client);
    const ok = await callTool(client, "smart_read_section", {
      section_line: 3,
      path: STRUCTURED,
      doc_version: ov.doc_version!,
    });
    expect(ok.structure_level).toBe("full");
  });

  it("search 缺 query → -32602", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(client, "smart_read_search", {}, -32602);
    expect(err.message).toContain("query");
  });

  it("参数类型非法（outline_from_line 非整数）→ -32602", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(
      client,
      "smart_read_outline",
      { path: "a.md", outline_from_line: 1.5 },
      -32602,
    );
    expect(err.message).toContain("outline_from_line");
  });

  it("outline_from_line=0 → -32602（它就是行号，而第 0 行不存在）", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(client, "smart_read_outline", { path: "a.md", outline_from_line: 0 }, -32602);
    expect(err.message).toContain("outline_from_line");
  });

  it("arguments 整个不是对象（null/数组/字符串）→ -32602 说人话，不是 -32603 假内部错误（本地工程台账『F 条』，2026-10-02）", async () => {
    const { client } = await setup();
    for (const args of [null, [1, 2], "x"]) {
      const err = await client
        .callTool({ name: "smart_read_outline", arguments: args as never })
        .catch((e: unknown) => e);
      expect((err as { code?: number }).code).toBe(-32602);
      expect((err as Error).message).toContain("arguments must be an object");
      // H 条同治：「MCP error <code>: 」前缀只在客户端出现一次，不再叠双
      expect((err as Error).message.match(/MCP error/g)).toHaveLength(1);
    }
  });
});

describe("S4 用法错误：热态缺 path 不泄漏已读内容（裁定 28 复核 E 条）", () => {
  it("进程已读过 A、B 两份文档后，三工具缺 path 照样全拒", async () => {
    // 防什么：上面几条钉子全是冷启动前提（每次 setup() 起全新 server）。若将来有人在 handler 层
    // 给「缺 path」加回兜底（比如"读最近读过的文档"），schema 层的精确 toEqual 钉子可能察觉不到
    // 行为已变——本条在进程热态下断言行为层：照拒（-32602）、消息点名 path、且错误体里
    // 连两份已读文档的一个特征字都不出现（拒绝时绝不泄漏文档内容）。
    const { client } = await setup();
    const PROSE = `${FIXTURES}messy-rambling.md`;
    const [ovA, ovB] = await Promise.all([outline(client), callTool(client, "smart_read_outline", { path: PROSE })]);
    // 两份都被真实读过（B 是无标题散文会降级，但响应包装照带回版本戳），进程进入热态
    expect(ovA.structure_level).toBe("full");
    expect(ovB.doc_version).toBeTruthy();

    // 泄漏探针不是固定特征词（内容敏感：泄漏片段恰好不含那几个词就漏检——对抗审查 M4a 实测绕过），
    // 而是两份文档**必然存在且彼此不同**的内容，现读现切：各自的文件名 + 各自正文第一行的原文切片。
    // 任何"把某份已读文档的内容/路径拼进错误体"的兜底都会撞上这两条，与文档写了什么无关。
    const nameA = "structured-3-levels.md";
    const nameB = "messy-rambling.md";
    const firstLineA = readFileSync(STRUCTURED, "utf8").split("\n", 1)[0];
    const firstLineB = readFileSync(PROSE, "utf8").split("\n", 1)[0];
    const leaks = [nameA, nameB, firstLineA.slice(0, 24), firstLineB.slice(0, 24)];
    //  sanity：探针彼此不同且非空，否则"没探到"不是"没泄漏"
    expect(new Set(leaks).size).toBe(leaks.length);
    for (const probe of leaks) expect(probe.length).toBeGreaterThan(0);

    const attempts: Array<[ToolName, Record<string, unknown>]> = [
      ["smart_read_outline", {}],
      ["smart_read_section", { section_line: 3, doc_version: ovA.doc_version! }],
      ["smart_read_search", { query: "架构" }],
    ];
    for (const [tool, args] of attempts) {
      const err = await expectProtocolError(client, tool, args, -32602);
      expect(err.message).toContain("path");
      for (const word of leaks) {
        expect(err.message).not.toContain(word);
      }
    }
  });
});

describe("S7 未知参数混入 → -32602（每工具 strict 模式）", () => {
  for (const name of ["smart_read_outline", "smart_read_section", "smart_read_search"]) {
    it(`${name} 拒绝未知参数`, async () => {
      const { client } = await setup();
      const err = await expectProtocolError(client, name, { evil_param: 1 }, -32602);
      expect(err.message).toContain("evil_param");
    });
  }

  it("section 收到 action 参数 → -32602（单工具时代入参不得残留）", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(
      client,
      "smart_read_section",
      { section_id: "s-架构总览", action: "read_section" },
      -32602,
    );
    expect(err.message).toContain("action");
  });
});

describe("未知工具名", () => {
  it("smart_read（旧单工具名）→ 协议错误，提示仅暴露三工具", async () => {
    const { client } = await setup();
    const err = await expectProtocolError(client, "smart_read", { path: STRUCTURED, action: "overview" }, -32600);
    expect(err.message).toContain("smart_read_outline");
    expect(err.message).toContain("smart_read_search");
  });
});

describe("S5/S6 outline 冒烟（裁定 31：无状态化，响应包装不再回带 session_id）", () => {
  it("outline 返回合法响应包装：mode 字段存在、版本戳回带、hint 指向真工具名", async () => {
    const { client } = await setup();
    // 教学样例默认不附（DESIGN 20261117）；本条验证样例本身，显式 include_hints=true
    const envelope = await outline(client, { include_hints: true });
    expect("session_id" in envelope).toBe(false);
    expect(envelope.structure_level).toBe("full");
    expect(typeof envelope.payload_bytes).toBe("number");
    expect(envelope).not.toHaveProperty("size_bytes");
    expect(envelope.doc_version).toBeTruthy();
    const hints = envelope.next_actions_hint ?? [];
    // 裁定 24：下钻 hint 只准出现目录那一行上抄得到的值（行号范围）；
    // 裁定 28：path 必填，hint 里带写实的 path；
    // 裁定 30（2026-10-02）：hint 一律印上 doc_version 版本戳——回传它=并发校验；
    // 2026-10-05：hint 里的 path 一律正斜杠（反斜杠照抄回请求是非法 JSON 转义，stdio 层静默无响应条治本）
    const drill = hints.find((h) => h.startsWith("smart_read_section(section_line="));
    expect(drill).toBeTruthy();
    expect(drill!).toMatch(/^smart_read_section\(section_line=\d+, depth=0, path=".+", doc_version=".+"\)$/);
    expect(drill!).toContain(`path=${JSON.stringify(forwardSlash(STRUCTURED))}`);
    expect(drill!).toContain(`doc_version=${JSON.stringify(envelope.doc_version!)}`);
    // PRD §3.2：hint 必须是可被 Agent 直接调用的真工具名，不得残留旧 action 名
    expect(hints.some((h) => /\bread_section\(/.test(h))).toBe(false);
    const structure = (
      envelope.payload as {
        structure: { outline: string; presentation: { encoding: string } };
      }
    ).structure;
    // 大纲载体就是 Markdown 目录本身：一行一条，井号来自原文
    expect(structure.presentation.encoding).toBe("markdown");
    expect(structure.outline.split("\n")).toHaveLength(outlineEntries(structure).length);
    expect(structure.outline).toMatch(/^# 架构总览 \{\d+-\d+ \d+ [\d.]+k?\}( \[[^\]]*\])?$/m);
  });

  it("带 session_id 调用 ⇒ 用法错误 -32602（字段已从 wire 删除，strict 校验拒绝未知参数）", async () => {
    const { client } = await setup();
    const err = await outline(client, { session_id: "sess-deadbeefdead" }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain("-32602");
    expect(String((err as Error).message)).toContain("session_id");
  });
});

describe("其余两工具冒烟（不抛异常、走 in-band 响应包装）", () => {
  it("section 真实返回节内容；search 真实检索返回命中响应包装", async () => {
    const { client } = await setup();
    const ov = await outline(client);
    const first = outlineEntries((ov.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure)[0];
    const rs = await callTool(client, "smart_read_section", {
      section_line: first.line_range[0],
      doc_version: ov.doc_version!,
      path: STRUCTURED,
    });
    expect(rs.structure_level).toBe("full");
    expect((rs.payload as { content: string }).content).toContain("# 架构总览");
    // 2026-11-27：响应不再回带 section_id（DESIGN 去掉wire上的section_id）；内部索引仍按它键控，
    // 但入口一直是 heading/section_line，wire 上留着只增体积。定位凭据仍由 section_path/line_range 承担。
    expect("section_id" in (rs.payload as Record<string, unknown>)).toBe(false);
    expect((rs.payload as { section_path: string }).section_path).toBe("架构总览");
    const search = await callTool(client, "smart_read_search", { query: "架构", path: STRUCTURED });
    expect(search.structure_level).toBe("full");
  });
});
