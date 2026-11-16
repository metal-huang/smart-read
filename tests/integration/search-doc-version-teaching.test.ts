/**
 * search 拒收 doc_version 的教学文案（2026-11-17 用户拍板）。
 *
 * 只改「smart_read_search + unrecognized_keys 且 keys 含 doc_version」这一种组合的文案：
 * 仍 strict 拒收、仍走 protocolError(-32602)，只把该 issue 的消息换成英文教学句
 * （search 无状态、不需要版本戳、去掉 doc_version 重试）。
 * search 的其它未知键、outline/section 的任何报错、三工具的正常调用全部保持原样。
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

/** 独占子目录：afterAll 整棵删 TMP，不能连带清走平级套件的临时目录 */
const TMP = fileURLToPath(new URL("../.tmp/search-doc-version-teaching/", import.meta.url));
const DOC = `${TMP}doc.md`;

/** 2026-11-17 拍板的教学句（英文；只在 search + doc_version 这一种组合注入） */
const TEACHING =
  "doc_version is not accepted by smart_read_search (it is stateless and needs no version stamp); remove doc_version and retry";
/** 教学句的识别短语：其它工具/其它未知键的报错里不得出现 */
const TEACHING_MARK = "is not accepted by smart_read_search";

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function callEnvelope(client: Client, name: string, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

/** 用法错误必须走协议层 -32602（不是 in-band 响应包装），返回错误对象供消息断言 */
async function expectInvalidParams(client: Client, name: string, args: Record<string, unknown>) {
  const err = (await client.callTool({ name, arguments: args }).catch((e: unknown) => e)) as Error & {
    code?: number;
  };
  expect(err.code).toBe(-32602);
  return err;
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 行号：1 # Guide / 3 Intro / 5 ## Install / 7 Run the installer. / 9 ## Usage / 11 Use it daily.
  writeFileSync(
    DOC,
    [
      "# Guide",
      "",
      "Intro paragraph.",
      "",
      "## Install",
      "",
      "Run the installer.",
      "",
      "## Usage",
      "",
      "Use it daily.",
    ].join("\n"),
    "utf8",
  );
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("search + doc_version：拒收时补教学句（行为不变，只改文案）", () => {
  it("search 多传 doc_version → -32602，消息含教学句（无状态、无需版本戳、去掉重试）", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_search", {
      query: "install",
      path: DOC,
      doc_version: "abc123abc123",
    });
    expect(err.message).toContain("doc_version");
    // 2026-11-17 拍板：该 issue 文案换成教学句；前缀与 -32602 不变
    expect(err.message).toContain(TEACHING);
    expect(err.message).toContain("Argument validation failed:");
    expect(err.message).not.toContain("Unrecognized key(s)");
  });

  it("search 其它未知键（foo）→ 仍通用 strict 报错，不含教学句", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_search", { query: "install", path: DOC, foo: 1 });
    expect(err.message).toContain("Unrecognized key(s) in object: 'foo'");
    expect(err.message).not.toContain(TEACHING_MARK);
  });

  it("search 同时多传 doc_version 与 foo → 仍 -32602，keys 含 doc_version 即触发教学句", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_search", {
      query: "install",
      path: DOC,
      doc_version: "abc123abc123",
      foo: 1,
    });
    // 契约按「keys 含 doc_version」判定：该 issue 文案换成教学句；拒收行为不变
    expect(err.message).toContain(TEACHING);
  });

  it("search 正常查询不受影响（命中照常、响应照常回带 doc_version）", async () => {
    const { client } = await setup();
    const env = await callEnvelope(client, "smart_read_search", { query: "installer", path: DOC });
    expect(env.error).toBeUndefined();
    expect(env.doc_version).toBeTruthy();
    const payload = env.payload as { total_hits: number; results: string };
    expect(payload.total_hits).toBeGreaterThan(0);
    expect(payload.results).toContain("Run the installer.");
  });
});

describe("outline/section 的报错与正常调用保持原样", () => {
  it("outline 续读缺 doc_version → 原 refine 教学消息不变，不含 search 教学句", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_outline", { path: DOC, outline_from_line: 5 });
    expect(err.message).toContain("Missing doc_version: it is required when outline_from_line continues an outline");
    expect(err.message).not.toContain(TEACHING_MARK);
  });

  it("outline 未知键 → 通用 strict 报错，不含 search 教学句", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_outline", { path: DOC, foo: 1 });
    expect(err.message).toContain("Unrecognized key(s) in object: 'foo'");
    expect(err.message).not.toContain(TEACHING_MARK);
  });

  it("outline 带真实戳续读照常成功", async () => {
    const { client } = await setup();
    const first = await callEnvelope(client, "smart_read_outline", { path: DOC });
    const cont = await callEnvelope(client, "smart_read_outline", {
      path: DOC,
      outline_from_line: 5,
      doc_version: first.doc_version!,
    });
    expect(cont.error).toBeUndefined();
  });

  it("section 缺 doc_version → 原 required_error 教学不变，不含 search 教学句", async () => {
    const { client } = await setup();
    const err = await expectInvalidParams(client, "smart_read_section", { path: DOC, section_line: 5 });
    expect(err.message).toContain("Missing doc_version: pass the real stamp from the previous response");
    expect(err.message).toContain('exactly "unverified"');
    expect(err.message).not.toContain(TEACHING_MARK);
  });

  it("section 未知键 → 通用 strict 报错，不含 search 教学句", async () => {
    const { client } = await setup();
    const first = await callEnvelope(client, "smart_read_outline", { path: DOC });
    const err = await expectInvalidParams(client, "smart_read_section", {
      path: DOC,
      section_line: 5,
      doc_version: first.doc_version!,
      foo: 1,
    });
    expect(err.message).toContain("Unrecognized key(s) in object: 'foo'");
    expect(err.message).not.toContain(TEACHING_MARK);
  });

  it("section 正常调用不受影响", async () => {
    const { client } = await setup();
    const first = await callEnvelope(client, "smart_read_outline", { path: DOC });
    const env = await callEnvelope(client, "smart_read_section", {
      path: DOC,
      section_line: 5,
      doc_version: first.doc_version!,
    });
    expect(env.error).toBeUndefined();
    expect((env.payload as { content: string }).content).toContain("Run the installer.");
  });
});
