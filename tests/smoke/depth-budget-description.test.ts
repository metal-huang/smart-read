/**
 * depth 参数描述公开单次正文预算数字（2026-11-15 拍板）。
 *
 * 只证明两件事：depth 描述里确实写着 CONFIG.sectionByteBudget（depth=0 单次正文上限）
 * 与 CONFIG.depthByteBudget（depth>=1 展开总预算），且超出即回 next_content_offset。
 * 断言用 CONFIG 的字符串形式，不硬编码 6000/16000，避免第二份字面量真源。
 * 单独成文件而非并入 handshake.test.ts：后者已达 max-lines 500 计数边界，任何新增代码行都会
 * 多出一条 max-lines 警告、把 lint 棘轮打红。
 */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";

const ABSENT_CONFIG = join(fileURLToPath(new URL("../.tmp/handshake/", import.meta.url)), "absent-config.json");

describe("depth 描述公开单次正文预算数字", () => {
  it("depth 描述的正文预算数与 CONFIG 同步，且写明 next_content_offset", async () => {
    const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
    const client = new Client({ name: "test-client", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const section = tools.find((tool) => tool.name === "smart_read_section");
    expect(section).toBeTruthy();
    const depth = (section!.inputSchema.properties as Record<string, { description: string }>).depth;
    expect(typeof depth.description).toBe("string");

    expect(depth.description).toContain(
      `at most ${CONFIG.sectionByteBudgetMaxCodepoints} codepoints / ${CONFIG.sectionByteBudget} bytes of direct content`,
    );
    expect(depth.description).toContain(
      `${CONFIG.depthByteBudgetMaxCodepoints} codepoints / ${CONFIG.depthByteBudget} bytes`,
    );
    expect(depth.description).toContain("next_content_offset");

    await client.close();
  });
});
