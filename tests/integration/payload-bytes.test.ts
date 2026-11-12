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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RequestMetric } from "../../src/metrics.js";
import { Runtime } from "../../src/runtime.js";
import { createSmartReadServer } from "../../src/server.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { outlineEntries } from "../../tools/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/payload-bytes/", import.meta.url));
const DOC = join(TMP, "doc.md");
const BODY = ["# 标题甲", "", "甲节正文。中文 UTF-8 不是一字一字节。", "", "## 子节乙", "", "子节正文。", ""].join(
  "\n",
);

interface OutlinePayload {
  file_meta: { path: string; size_bytes: number };
  structure: { outline: string; presentation: { encoding: string } };
}
interface SectionPayload {
  content_bytes: number;
  direct_bytes: number;
  subtree_bytes: number;
  remaining_bytes: number;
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
