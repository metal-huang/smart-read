/**
 * section 的 doc_version 只认完整字符串 "unverified" 为跳过版本比对的哨兵（2026-11-13）。
 * 旧实现把该串当成普通戳，走版本不符的业务失败、不读内容。先把这条钉死，再改产品。
 * 哨兵只对 section 生效：outline 续读仍要上一窗真实戳，search 多传该字段仍是 strict -32602。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { UNVERIFIED_DOC_VERSION } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { forwardSlash } from "../helpers/paths.js";

const TMP = fileURLToPath(new URL("../.tmp/unverified-stamp/", import.meta.url));
const DOC = join(TMP, "doc.md");
const NESTED = "# Alpha\n\n正文甲。\n\n## Child\n\n子节正文。\n\n# Beta\n\n正文乙。\n";
const BODY = "# Alpha\n\n正文甲。\n\n# Beta\n\n正文乙。\n";
const SENTINEL = UNVERIFIED_DOC_VERSION;
const UNVERIFIED_NOTICE =
  "doc_version was the explicit unverified sentinel, so this call did not compare versions and used the file now on disk. Pass this response's doc_version back verbatim next time";
const CWD_NOTICE = "Relative path resolved against the server working directory:";
const gates = CONFIG as unknown as { outlineWindowMaxBytes: number };
const ORIGINAL_WINDOW = gates.outlineWindowMaxBytes;

function writeDoc(text = BODY): void {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC, text, "utf8");
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "unverified-stamp-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

async function expectInvalid(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Error> {
  const err = await client.callTool({ name, arguments: args }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as { code?: number }).code).toBe(-32602);
  return err as Error;
}

const outline = (client: Client, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path: DOC, ...extra });
const section = (client: Client, args: Record<string, unknown>) =>
  call(client, "smart_read_section", { path: DOC, heading: "Alpha", ...args });

function contentOf(env: Envelope): string {
  return (env.payload as { content?: string } | null)?.content ?? "";
}

beforeAll(() => writeDoc());
afterEach(() => {
  gates.outlineWindowMaxBytes = ORIGINAL_WINDOW;
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

function expectSentinelFailure(env: Envelope): void {
  expect(env.error).toBeTruthy();
  expect(JSON.stringify(env.payload)).not.toContain("content");
  expect(env.notices ?? []).toContain(UNVERIFIED_NOTICE);
  expect((env.notices ?? []).join("\n")).not.toContain("returned the file now on disk");
  expect(env.doc_version).toMatch(/^[0-9a-f]{12}$/);
}

describe("section doc_version 哨兵", () => {
  it("完整字符串 unverified 读当前内容，响应回带 12 位真实戳并声明未比对", async () => {
    const client = await setup();
    const opened = await outline(client);
    const rs = await section(client, { doc_version: SENTINEL });

    expect(rs.error).toBeUndefined();
    expect(contentOf(rs)).toContain("正文甲");
    expect(rs.doc_version).toBe(opened.doc_version);
    expect(rs.doc_version).toMatch(/^[0-9a-f]{12}$/);
    expect(rs.doc_version).not.toBe(SENTINEL);
    expect(rs.notices ?? []).toContain(UNVERIFIED_NOTICE);
    const hints = (rs.next_actions_hint ?? []).join("\n");
    expect(hints).toContain(`doc_version=${JSON.stringify(rs.doc_version)}`);
    expect(hints).not.toMatch(/doc_version="unverified"/);
  });

  it("哨兵加错行号仍照读并报当前范围，但不声称戳一致", async () => {
    const client = await setup();
    const opened = await outline(client);
    const skipped = await section(client, { section_line: 3, doc_version: SENTINEL });
    expect(skipped.error).toBeUndefined();
    expect(contentOf(skipped)).toContain("正文甲");
    expect(skipped.notices ?? []).toContain(UNVERIFIED_NOTICE);
    expect((skipped.notices ?? []).join("\n")).toContain("doc_version was not compared");
    expect((skipped.notices ?? []).join("\n")).not.toContain("file version is unchanged");

    const matched = await section(client, { section_line: 3, doc_version: opened.doc_version });
    expect((matched.notices ?? []).join("\n")).toContain(
      "file version is unchanged because doc_version matches the current version",
    );
    expect(matched.notices ?? []).not.toContain(UNVERIFIED_NOTICE);
  });

  it("把响应里的真实戳原样回传后成功，且不再带 unverified notice", async () => {
    const client = await setup();
    const first = await section(client, { doc_version: SENTINEL });
    const again = await section(client, { doc_version: first.doc_version });

    expect(again.error).toBeUndefined();
    expect(contentOf(again)).toContain("正文甲");
    expect(again.doc_version).toBe(first.doc_version);
    expect(again.notices ?? []).not.toContain(UNVERIFIED_NOTICE);
  });

  it("文件改变后旧真实戳仍失败且不读内容，哨兵再读到新内容", async () => {
    const client = await setup();
    const before = await outline(client);
    writeDoc("# Alpha\n\n正文甲已改。\n\n# Beta\n\n正文乙。\n");

    const stale = await section(client, { doc_version: before.doc_version });
    expect(stale.payload).toBeNull();
    expect(stale.error).toContain("doc_version does not match the current version");
    expect(JSON.stringify(stale)).not.toContain("正文甲已改");

    const fresh = await section(client, { doc_version: SENTINEL });
    expect(fresh.error).toBeUndefined();
    expect(contentOf(fresh)).toContain("正文甲已改");
    expect(fresh.doc_version).toMatch(/^[0-9a-f]{12}$/);
    expect(fresh.doc_version).not.toBe(before.doc_version);
    writeDoc();
  });

  it("缺失与空串仍是 -32602，大小写、空白与 latest 不走哨兵", async () => {
    const client = await setup();
    const missing = await expectInvalid(client, "smart_read_section", { path: DOC, heading: "Alpha" });
    expect(missing.message).toContain("Missing doc_version");
    expect(missing.message).toContain('"unverified"');

    const empty = await expectInvalid(client, "smart_read_section", {
      path: DOC,
      heading: "Alpha",
      doc_version: "",
    });
    expect(empty.message).toContain("doc_version must not be empty");

    const nulled = await expectInvalid(client, "smart_read_section", {
      path: DOC,
      heading: "Alpha",
      doc_version: null,
    });
    expect(nulled.message).toContain("doc_version");

    const variants = ["Unverified", " unverified", "unverified ", "latest"];
    const rejected = await Promise.all(variants.map((variant) => section(client, { doc_version: variant })));
    for (const [index, rs] of rejected.entries()) {
      const variant = variants[index];
      expect(rs.payload, variant).toBeNull();
      expect(rs.error, variant).toContain("doc_version does not match the current version");
      expect(rs.notices ?? [], variant).not.toContain(UNVERIFIED_NOTICE);
    }
  });
});

describe("哨兵失败出口仍说明未比对，且不覆盖路径锚定", () => {
  it("文头越界、节范围越界和查无都带哨兵 notice，但不声称已返回文件", async () => {
    const client = await setup();
    writeDoc("前言甲。\n\n# Alpha\n\n正文甲。\n");
    const preamble = await call(client, "smart_read_section", {
      path: DOC,
      section_line: 1,
      start_from_line: 3,
      doc_version: SENTINEL,
    });
    expect(preamble.error).toContain("outside the preamble");
    expectSentinelFailure(preamble);

    writeDoc(NESTED);
    const outside = await section(client, { heading: "Alpha", start_from_line: 9, doc_version: SENTINEL });
    expect(outside.error).toContain("outside");
    expectSentinelFailure(outside);

    const missing = await section(client, { heading: "不存在的标题", doc_version: SENTINEL });
    expect(missing.error).toContain("No section");
    expectSentinelFailure(missing);
    writeDoc();
  });

  it("固定开销耗尽预算时带哨兵 notice，且不交付正文", async () => {
    const client = await setup();
    gates.outlineWindowMaxBytes = 600;
    const rs = await section(client, { doc_version: SENTINEL });
    expect(rs.error).toContain("Fixed response overhead exhausted");
    expectSentinelFailure(rs);
    expect(JSON.stringify(rs)).not.toContain("正文甲");
  });

  it("相对路径退回 cwd 的查无响应同时保留 cwd notice 与哨兵 notice", async () => {
    const client = await setup();
    const rel = relative(process.cwd(), DOC);
    expect(resolve(rel)).toBe(DOC);
    const rs = await call(client, "smart_read_section", {
      path: rel,
      heading: "不存在的标题",
      doc_version: SENTINEL,
    });
    expect(rs.error).toContain("No section");
    expectSentinelFailure(rs);
    expect((rs.notices ?? []).some((notice) => notice.includes(`${CWD_NOTICE} ${forwardSlash(DOC)}`))).toBe(true);
  });

  it("相对路径退回 cwd 且戳不符时保留 cwd notice，不加哨兵 notice", async () => {
    const client = await setup();
    const before = await outline(client);
    writeDoc("# Alpha\n\n正文甲已改。\n\n# Beta\n\n正文乙。\n");
    const rel = relative(process.cwd(), DOC);
    expect(resolve(rel)).toBe(DOC);
    const rs = await call(client, "smart_read_section", {
      path: rel,
      heading: "Alpha",
      doc_version: before.doc_version,
    });
    expect(rs.error).toContain("doc_version does not match the current version");
    expect(rs.payload).toBeNull();
    expect(JSON.stringify(rs)).not.toContain("正文甲已改");
    expect((rs.notices ?? []).some((notice) => notice.includes(`${CWD_NOTICE} ${forwardSlash(DOC)}`))).toBe(true);
    expect(rs.notices ?? []).not.toContain(UNVERIFIED_NOTICE);
    writeDoc();
  });
});

describe("哨兵不改变查无，也不进入 outline 与 search", () => {
  it("哨兵不改变查无：失败响应仍回带真实戳并声明未比对", async () => {
    const client = await setup();
    const opened = await outline(client);
    const rs = await section(client, { heading: "不存在的标题", doc_version: SENTINEL });
    expect(rs.error).toContain("No section");
    expect(rs.doc_version).toBe(opened.doc_version);
    expect(rs.doc_version).toMatch(/^[0-9a-f]{12}$/);
    expect(rs.notices ?? []).toContain(UNVERIFIED_NOTICE);
    expect(JSON.stringify(rs.payload)).not.toContain("正文甲");
  });

  it("outline 续读传哨兵仍按版本不符失败，search 多传该字段仍是 -32602", async () => {
    const client = await setup();
    writeFileSync(DOC, Array.from({ length: 2100 }, (_, i) => `## S${i}\n\nx\n`).join("\n"), "utf8");
    const first = await outline(client);
    const fromLine = (first.payload as { structure: { next_outline_from_line: number | null } }).structure
      .next_outline_from_line;
    expect(fromLine).not.toBeNull();

    const continued = await outline(client, { outline_from_line: fromLine, doc_version: SENTINEL });
    expect(continued.payload).toBeNull();
    expect(continued.error).toContain("outline continuation cursor is invalid");
    expect(continued.doc_version).not.toBe(SENTINEL);

    const echoed = await outline(client, { outline_from_line: fromLine, doc_version: first.doc_version });
    expect(echoed.error).toBeUndefined();
    expect(echoed.doc_version).toBe(first.doc_version);

    const extra = await expectInvalid(client, "smart_read_search", {
      path: DOC,
      query: "S0",
      doc_version: SENTINEL,
    });
    expect(extra.message).toContain("doc_version");
    writeDoc();
  });
});
