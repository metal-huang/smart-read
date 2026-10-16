/**
 * search 截断提示的闸型分叉（2026-10-10 对抗审查黄项钉子）：截断可能由条数闸（limit）
 * 或字节闸（40 KB）造成，两者的对症指引不同——撞字节闸时调 limit 无效，指引必须改走精读。
 * 独立成文件：search-actions.test.ts 已顶在 max-lines 帽上，塞不下这组载体。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";

/** 独占子目录：afterAll 整棵删 TMP，不能连带清走平级套件的临时目录 */
const TMP = fileURLToPath(new URL("../.tmp/search-byte-gate/", import.meta.url));
/** 两处宽行命中、首单元吃满 40 KB——截断由字节闸而非 limit 造成 */
const BYTE_GATE_DOC = `${TMP}byte-gate.md`;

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
  truncated: boolean;
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(
    BYTE_GATE_DOC,
    [
      "# 宽行海",
      ...Array.from({ length: 130 }, (_, i) => {
        const n = i + 2;
        const hit = n === 60 || n === 120;
        return `${hit ? `第${n}行蓝鲸` : `第${n}行`}${"填".repeat(hit ? 198 : 200)}`;
      }),
    ].join("\n"),
    "utf8",
  );
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("search 截断提示的闸型分叉（2026-10-10 对抗审查黄项）", () => {
  it("字节闸先于条数闸停：撞 40 KB 预算时不建议调高 limit，指引改走精读", async () => {
    const { client } = await setup();
    // context=50 时首命中把 40 KB 预算装满，第二条命中的命中行装不下而止——shown 1 < 上限 100，纯字节闸形态
    const envelope = await call(client, "smart_read_search", { query: "蓝鲸", path: BYTE_GATE_DOC, context: 50 });
    const p = envelope.payload as SearchPayload;
    expect(p.total_hits).toBe(2);
    expect(p.shown_hits).toBe(1);
    expect(p.truncated).toBe(true);
    // context 裁减 notice 也含「40 KB」字样，用「只装下前」（现印英文 fit only the first）锁定字节闸分叉文案
    const notice = (envelope.notices ?? []).find((n) => n.includes("fit only the first"));
    expect(notice).toBeDefined();
    expect(notice).toContain("Found 2 hits");
    expect(notice).toContain("fit only the first 1");
    expect(notice).toContain("smart_read_section");
    // 调 limit 无效（条数闸没被触碰），文案不得误导
    expect(notice!.includes("Raise limit")).toBe(false);
  });
});
