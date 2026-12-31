/**
 * 响应 payload 字节字段改名（2026-11-12）。
 *
 * 顶层字段只量 payload 的 JSON UTF-8 字节，与 file_meta.size_bytes（磁盘文件）同名不同义。
 * 旧实现仍叫 size_bytes；本文件先在旧实现上跑红，再改产品。
 * 不改 children / outline 条目 / 目录尾注 / section 子树字节字段，也不改遥测字段名。
 */
import { statSync } from "node:fs";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CONFIG } from "../../src/config.js";
import type { RequestMetric } from "../../src/metrics.js";
import { Runtime } from "../../src/runtime.js";
import { createSmartReadServer } from "../../src/server.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { outlineEntries } from "../../tools/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/payload-bytes/", import.meta.url));
const DOC = join(TMP, "doc.md");
const DIR_MD = join(TMP, "dir.md");
const PREAMBLE_DOC = join(TMP, "preamble.md");
const BODY = ["# 标题甲", "", "甲节正文。中文 UTF-8 不是一字一字节。", "", "## 子节乙", "", "子节正文。", ""].join(
  "\n",
);
const gates = CONFIG as unknown as { outlineWindowMaxBytes: number };
const ORIGINAL_WINDOW_MAX_BYTES = gates.outlineWindowMaxBytes;

interface OutlinePayload {
  file_meta: { path: string; size_bytes: number };
  structure: { outline: string; presentation: { encoding: string } };
}
interface SectionPayload {
  content: string;
  content_bytes: number;
  direct_bytes: number;
  subtree_bytes: number;
  remaining_bytes: number;
  truncated: boolean;
  next_content_offset: number | null;
  children: Array<{ size_bytes: number; title: string }>;
}

function setup(records?: RequestMetric[]): Promise<Client> {
  const server = createSmartReadServer(
    new Runtime({
      configPath: join(TMP, "absent-config.json"),
      metricsSink: records ? { record: (metric) => records.push(metric) } : undefined,
    }),
  );
  const client = new Client({ name: "payload-bytes-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  return Promise.all([server.connect(serverTransport), client.connect(clientTransport)]).then(() => client);
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((item) => item.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

/** 顶层只计 payload JSON 的 UTF-8 字节，不计整个信封。 */
function assertPayloadBytes(envelope: Envelope): void {
  const raw = envelope as Envelope & { size_bytes?: number; payload_bytes?: number };
  const expected = Buffer.byteLength(JSON.stringify(envelope.payload ?? null), "utf8");
  expect(raw).not.toHaveProperty("size_bytes");
  expect(raw.payload_bytes).toBe(expected);
  expect(Buffer.byteLength(JSON.stringify(envelope), "utf8")).toBeGreaterThan(expected);
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC, BODY, "utf8");
  mkdirSync(DIR_MD, { recursive: true });
  const preambleParagraphs = Array.from(
    { length: 40 },
    (_, i) => `前言段落 ${i}：` + `\\"转义字符与中文内容\\"${"文".repeat(120)}`,
  );
  writeFileSync(PREAMBLE_DOC, [...preambleParagraphs, "", "# 正文首节", "", "正文内容。"].join("\n\n"), "utf8");
});
afterEach(() => {
  gates.outlineWindowMaxBytes = ORIGINAL_WINDOW_MAX_BYTES;
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("响应信封顶层 payload_bytes", () => {
  it("三个工具的成功响应只有 payload_bytes，值等于 payload JSON 的 UTF-8 字节数", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: DOC });
    const section = await call(client, "smart_read_section", {
      path: DOC,
      section_line: 1,
      depth: 1,
      doc_version: outline.doc_version,
    });
    const search = await call(client, "smart_read_search", { path: DOC, query: "甲节" });

    for (const envelope of [outline, section, search]) {
      expect(envelope.error).toBeUndefined();
      assertPayloadBytes(envelope);
    }
  });

  it("业务失败同样只有 payload_bytes；file_meta.size_bytes 仍是文件 stat", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: DOC });
    const fileMeta = (outline.payload as OutlinePayload).file_meta;
    expect(fileMeta.size_bytes).toBe(statSync(DOC).size);

    const missing = await call(client, "smart_read_outline", { path: join(TMP, "missing.md") });
    const mismatch = await call(client, "smart_read_section", {
      path: DOC,
      section_line: 1,
      doc_version: "bogus-stamp",
    });
    for (const envelope of [missing, mismatch]) {
      expect(envelope.error).toBeTruthy();
      assertPayloadBytes(envelope);
    }
  });

  it("children 与目录尾注保持 size_bytes；section 子树字段不改名", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: DOC });
    const structure = (outline.payload as OutlinePayload).structure;
    const entries = outlineEntries(structure);
    const child = entries.find((entry) => entry.title.includes("子节乙"));
    expect(child).toBeTruthy();
    expect(child!.size_bytes).toBeGreaterThan(0);
    expect(structure.outline).toContain(` ${child!.size_bytes}`);

    const section = await call(client, "smart_read_section", {
      path: DOC,
      section_line: 1,
      depth: 1,
      doc_version: outline.doc_version,
    });
    const payload = section.payload as SectionPayload;
    expect(payload.children[0]?.size_bytes).toBe(child!.size_bytes);
    for (const key of ["content_bytes", "direct_bytes", "subtree_bytes", "remaining_bytes"] as const) {
      expect(typeof payload[key]).toBe("number");
    }
    expect(payload).not.toHaveProperty("payload_bytes");
  });

  it("遥测 response_bytes 等于 payload_bytes，size_bytes 仍是文件大小；候选回校只记一次", async () => {
    const records: RequestMetric[] = [];
    const client = await setup(records);
    const outline = await call(client, "smart_read_outline", { path: DOC });
    const outlineRows = records.filter((row) => row.tool === "smart_read_outline");
    expect(outlineRows).toHaveLength(1);
    expect(outlineRows[0].response_bytes).toBe((outline as Envelope & { payload_bytes: number }).payload_bytes);
    expect(outlineRows[0].size_bytes).toBe(statSync(DOC).size);

    const wide = ["# 宽行", "", ...Array.from({ length: 80 }, (_, i) => `${i} ${"洪".repeat(400)}`)].join("\n");
    const widePath = join(TMP, "wide.md");
    writeFileSync(widePath, wide, "utf8");
    const before = records.length;
    const search = await call(client, "smart_read_search", { path: widePath, query: "洪", context: 50 });
    const searchRows = records.slice(before).filter((row) => row.tool === "smart_read_search");
    expect(searchRows).toHaveLength(1);
    expect(searchRows[0].response_bytes).toBe((search as Envelope & { payload_bytes: number }).payload_bytes);
    expect(searchRows[0].size_bytes).toBe(statSync(widePath).size);
    expect(searchRows[0].response_bytes).not.toBe(searchRows[0].size_bytes);
  });
});

describe("非普通文件拦截与文头直读整响应字节闸", () => {
  it("以 .md 结尾的目录在 readFile 之前被拒绝为非普通文件", async () => {
    const client = await setup();
    const res = await call(client, "smart_read_outline", { path: DIR_MD });
    expect(res.error).toContain("not a regular file");
    expect(res.error).not.toContain("Retry unchanged later");
    expect(res.structure_level).toBe("none");
    expect(res.payload).toBeNull();
    assertPayloadBytes(res);
  });

  it("文头零散行直读遵守整响应字节闸：超限时回校截断且只记一次遥测，固定开销耗尽时回业务失败", async () => {
    const records: RequestMetric[] = [];
    const client = await setup(records);
    const outline = await call(client, "smart_read_outline", { path: PREAMBLE_DOC });
    expect(outline.error).toBeUndefined();

    // 默认 40 KB 闸下长文头直读受整响应字节上限约束且可续读
    const normal = await call(client, "smart_read_section", {
      path: PREAMBLE_DOC,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(normal.error).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(normal), "utf8")).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    assertPayloadBytes(normal);

    // 收紧整响应上限触发回校循环：返回截断文头，整响应不越闸，且候选回校只记一次遥测
    gates.outlineWindowMaxBytes = 4_096;
    const before = records.length;
    const tight = await call(client, "smart_read_section", {
      path: PREAMBLE_DOC,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(tight.error).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(tight), "utf8")).toBeLessThanOrEqual(4_096);
    const tightPayload = tight.payload as SectionPayload;
    expect(tightPayload.truncated).toBe(true);
    expect(tightPayload.next_content_offset).toBeGreaterThan(0);
    expect(records.slice(before).filter((row) => row.tool === "smart_read_section")).toHaveLength(1);

    // 固定开销已超整响应上限时回业务失败，不交付部分正文
    gates.outlineWindowMaxBytes = 600;
    const exhausted = await call(client, "smart_read_section", {
      path: PREAMBLE_DOC,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(exhausted.error).toContain("Fixed response overhead exhausted");
    expect(exhausted.payload).toBeNull();
    assertPayloadBytes(exhausted);
  });
});
