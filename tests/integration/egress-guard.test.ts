/**
 * 出口体积兜底（2026-10-05 本地工程台账『§三』）：outline/search 的双闸"回校一次"固定两轮、原本没有
 * 后置断言——预留开销逼近闸值时第二轮字节预算可 ≤0，「首条无条件交付」会合法越闸。
 * router 出口现在各有一次终局自检：仍越闸就退化为"只给响应包装不给正文"并写 notice。
 * 触发方式：把主闸常量临时改小（运行时可写、用例内恢复），让固定开销必然越闸。
 * 证伪方式：删掉 router 里任一处终局兜底，对应用例立即变红（正文非空 / notice 缺失）。
 */
import { beforeAll, afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";

const TMP = fileURLToPath(new URL("../.tmp/egress-guard/", import.meta.url));
const DOC = join(TMP, "doc.md");

/** CONFIG 是 as const 的平面对象（属性运行时可写）；测试把闸改小后必须恢复 */
const gates = CONFIG as unknown as { outlineWindowMaxBytes: number; searchResponseMaxBytes: number };
const ORIGINAL = {
  outlineWindowMaxBytes: gates.outlineWindowMaxBytes,
  searchResponseMaxBytes: gates.searchResponseMaxBytes,
};

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(
    DOC,
    `# 标题\n\n正文填充文字。\n\n${Array.from({ length: 30 }, (_, i) => `## 节${i}\n\n内容${i}填充文字\n`).join("\n")}`,
    "utf8",
  );
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "egress-guard-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

beforeAll(writeDocs);
afterEach(() => Object.assign(gates, ORIGINAL));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("出口终局兜底：固定开销越闸时退化为只给响应包装", () => {
  it("outline：仍越闸 ⇒ 目录文本从略 + notice，元信息照给", async () => {
    gates.outlineWindowMaxBytes = 600; // 连响应包装固定开销都装不下 ⇒ 两轮后仍越闸
    const client = await setup();
    const rs = await call(client, "smart_read_outline", { path: DOC });
    const structure = (rs.payload as { structure: { outline: string; total_sections: number } }).structure;
    expect(structure.outline).toBe("");
    expect(structure.total_sections).toBe(31);
    expect(rs.notices?.join()).toContain("outline text omitted");
    expect(rs.notices?.join()).toContain("Outline format:");
  });

  it("outline：续读触发兜底时不得误报『越过最后一条』（对抗审查 P1 回归锁）", async () => {
    gates.outlineWindowMaxBytes = 600;
    const client = await setup();
    const first = await call(client, "smart_read_outline", { path: DOC });
    const rs = await call(client, "smart_read_outline", {
      path: DOC,
      outline_from_line: 5,
      doc_version: first.doc_version,
    });
    const notices = rs.notices?.join() ?? "";
    expect(notices).toContain("outline text omitted");
    expect(notices).not.toContain("Outline format:");
    expect(notices).not.toContain("beyond the final outline entry");
  });

  it("search：仍越闸 ⇒ 命中文本从略 + notice，命中统计照给", async () => {
    gates.searchResponseMaxBytes = 400; // 连响应包装固定开销都装不下 ⇒ 两轮后仍越闸
    const client = await setup();
    const rs = await call(client, "smart_read_search", { path: DOC, query: "填充文字" });
    const payload = rs.payload as { total_hits: number; shown_hits: number; results: string };
    expect(payload.results).toBe("");
    expect(payload.shown_hits).toBe(0);
    expect(payload.total_hits).toBeGreaterThan(0); // 闸只切交付，不切事实
    expect(rs.notices?.join()).toContain("result text omitted");
  });
});
