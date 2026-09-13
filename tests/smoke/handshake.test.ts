/** S1–S8 冒烟矩阵（设计 §5.3）：InMemoryTransport 握手 + 全 action 冒烟 + 失败路径。 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fileURLToPath } from "node:url";
import type { Envelope } from "../../src/types.js";
import { createSmartReadServer, SERVER_INFO } from "../../src/server.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = `${FIXTURES}structured-3-levels.md`;

async function setup() {
  const server = createSmartReadServer();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

async function callSmartRead(
  client: Client,
  args: Record<string, unknown>,
): Promise<Envelope> {
  const result = await client.callTool({ name: "smart_read", arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

describe("S1 握手", () => {
  it("initialize 成功，serverInfo 与 capabilities 正确", async () => {
    const { client } = await setup();
    const info = client.getServerVersion();
    expect(info?.name).toBe(SERVER_INFO.name);
    expect(info?.version).toBe(SERVER_INFO.version);
    expect(client.getServerCapabilities()?.tools).toBeDefined();
  });
});

describe("S2/S8 工具清单", () => {
  it("恰好 1 个工具 smart_read，schema 契约正确", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1); // S8 单工具红线
    const tool = tools[0]!;
    expect(tool.name).toBe("smart_read");
    expect(tool.inputSchema.required).toContain("path");
    const props = Object.keys(tool.inputSchema.properties as object);
    expect(props).toEqual(
      expect.arrayContaining(["path", "action", "section_id", "depth", "query", "session_id", "content_offset"]),
    );
    expect(props).toHaveLength(7);
  });
});

describe("S3 未握手调用", () => {
  it("未连接就调用工具被拒绝", async () => {
    const server = createSmartReadServer();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    // 不连接，直接调用
    await expect(client.callTool({ name: "smart_read", arguments: { path: "x.md" } })).rejects.toThrow();
    void server;
  });
});

describe("S4/S7 参数校验失败路径", () => {
  it("path 缺失 → -32602，错误信息含字段名", async () => {
    const { client } = await setup();
    const err = await client.callTool({ name: "smart_read", arguments: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("path");
  });

  it("action 非法枚举 → -32602", async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read", arguments: { path: "a.md", action: "download" } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
  });

  it("未知参数混入 → -32602（strict 模式）", async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read", arguments: { path: "a.md", evil_param: 1 } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("evil_param");
  });

  it("未知工具名 → 协议错误", async () => {
    const { client } = await setup();
    await expect(client.callTool({ name: "get_outline", arguments: { path: "a.md" } })).rejects.toThrow();
  });
});

describe("S5/S6 overview 冒烟与会话复用", () => {
  it("overview 返回合法信封：session_id 生成、hint 含下钻示例", async () => {
    const { client } = await setup();
    const envelope = await callSmartRead(client, { path: STRUCTURED });
    expect(envelope.session_id).toMatch(/^sess-[0-9a-f]{12}$/);
    expect(envelope.mode).toBe("structured");
    expect(typeof envelope.token_estimate).toBe("number");
    expect(envelope.document_id).toBeTruthy();
    const hints = envelope.next_actions_hint ?? [];
    expect(hints.some((h) => h.startsWith("read_section(section_id="))).toBe(true);
    const structure = (envelope.payload as { structure: { tree: unknown[] } }).structure;
    expect(structure.tree.length).toBeGreaterThan(0);
  });

  it("携带 session_id 复用同一会话", async () => {
    const { client } = await setup();
    const first = await callSmartRead(client, { path: STRUCTURED });
    const second = await callSmartRead(client, { path: STRUCTURED, session_id: first.session_id });
    expect(second.session_id).toBe(first.session_id);
  });

  it("传入未知 session_id → 生成新 id 回传", async () => {
    const { client } = await setup();
    const envelope = await callSmartRead(client, { path: STRUCTURED, session_id: "sess-deadbeefdead" });
    expect(envelope.session_id).not.toBe("sess-deadbeefdead");
    expect(envelope.session_id).toMatch(/^sess-[0-9a-f]{12}$/);
  });
});

describe("action 冒烟", () => {
  it("read_section 真实返回节内容；search 返回占位信封且不抛异常", async () => {
    const { client } = await setup();
    const rs = await callSmartRead(client, { path: STRUCTURED, action: "read_section", section_id: "s-架构总览" });
    expect(rs.mode).toBe("structured");
    expect((rs.payload as { content: string }).content).toContain("# 架构总览");
    const search = await callSmartRead(client, { path: STRUCTURED, action: "search", query: "架构" });
    expect(search.mode).toBe("structured");
  });

  it("read_section 缺 section_id → -32602（按动作必填校验）", async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read", arguments: { path: STRUCTURED, action: "read_section" } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("section_id");
  });

  it("status 返回会话内文档条目", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: STRUCTURED });
    const status = await callSmartRead(client, { path: STRUCTURED, action: "status", session_id: overview.session_id });
    const docs = (status.payload as { documents: Array<{ document_id: string }> }).documents;
    expect(docs).toHaveLength(1);
    expect(docs[0]!.document_id).toBe(overview.document_id);
  });
});
