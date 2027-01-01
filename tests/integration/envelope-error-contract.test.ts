/**
 * 裁定 32：响应包装契约拆分（2026-10-06）的钉子面。
 *
 * 裁定前`mode` 一个值扛两个互相矛盾的语义：既是"提取出多少结构"，又是"这次调用是不是失败"。
 * 于是所有业务失败都硬填 `mode: "plain_text"`——查无一份结构完好的文档，也在说"这文件不是 Markdown"。
 * 实测害处不在推断而在误判：2026-09-26 裁定 24 的冷启动盲测里，被测者真闪出过"这份 PRD 是不是没结构"。
 *
 * 本文件钉的是**拆分后的四条契约**（DESIGN §2.2/§3）：
 * ①失败响应必带 `error`，成功响应恒不带——判定失败的唯一依据是它的有无，不再看档位值；
 * ②已读到文档的失败，档位照实填（查无全绿文档 ⇒ `full`）；
 * ③没读到文件的失败，档位恒为 `none`（那是真话，不是谎报）；
 * ④`structure_level_reason` 只解释档位、不承载失败原因。
 *
 * 断言口径：**钉字段与值，不钉文案**。措辞是实现细节，改文案不该让本文件变红
 *（散落各文件的旧用例已经钉了 `toContain("不落在")` 这类关键词，那是既有惯例，本文件不新增）。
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

const TMP = fileURLToPath(new URL("../.tmp/ruling32/", import.meta.url));

/** 结构完好：有标题层级 ⇒ 档位 full。查无它，才能验"已读到文档的失败带真实档位" */
const STRUCTURED = join(TMP, "structured.md");
/** 无标题结构 ⇒ 档位 paragraphs。降级文档里查无，验"照实填"而不是无脑填 full */
const PROSE = join(TMP, "prose.md");
/** 空文件：当前唯一成功路径上的 `none` 场景（空文件没有任何结构，none 是真话） */
const EMPTY = join(TMP, "empty.md");
/** 非 .md：G1 扩展名闸门拒读 ⇒ 没读到文件 ⇒ 恒 none */
const NON_MD = join(TMP, "tool.py");

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(STRUCTURED, "# 标题\n\n甲节正文。\n\n## 子节\n\n子节正文。\n", "utf8");
  writeFileSync(PROSE, "没有标题的第一段。\n\n没有标题的第二段。\n", "utf8");
  writeFileSync(EMPTY, "", "utf8");
  writeFileSync(NON_MD, "print('x')\n", "utf8");
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "ruling32-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const outline = (client: Client, path: string): Promise<Envelope> => call(client, "smart_read_outline", { path });

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  writeDocs();
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("裁定 32 §2.2：error 的有无是判定失败的唯一依据", () => {
  it("成功响应恒不带 error（三个工具都验一遍）", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);

    const sec = await call(client, "smart_read_section", {
      path: STRUCTURED,
      section_line: 1,
      doc_version: doc.doc_version,
    });
    const sea = await call(client, "smart_read_search", { path: STRUCTURED, query: "甲节" });

    for (const env of [doc, sec, sea]) {
      expect(env.structure_level).toBe("full");
      expect(env.error).toBeUndefined();
    }
  });

  it("业务失败必带 error，且失败原因不再寄生在档位字段里", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    const miss = await call(client, "smart_read_section", {
      path: STRUCTURED,
      heading: "查无此节",
      doc_version: doc.doc_version,
    });
    // 载荷形状（失败时 payload 只回 requested）不在本文件断言范围；本文件只钉字段与档位
    expect(miss.error).toBeTruthy();
    expect(typeof miss.error).toBe("string");
    // 档位字段不承载失败原因：档位仍是 full，说明里没有"查无"这类失败措辞
    expect(miss.structure_level).toBe("full");
    expect(miss.structure_level_reason).toBeUndefined(); // full 档位不出现档位解释
  });

  it("没读到文档的失败：恒 none（不是谎报，是真话）+ 必带 error", async () => {
    const client = await setup();
    const notFound = await outline(client, join(TMP, "does-not-exist.md"));
    expect(notFound.structure_level).toBe("none");
    expect(notFound.error).toBeTruthy();
    // 没读到文件 ⇒ structure_level_reason 不单独出现（error 已解释了整个响应为什么没有任何东西）
    expect(notFound.structure_level_reason).toBeUndefined();

    // G1 扩展名闸门：同属"没读到文件"族
    const denied = await outline(client, NON_MD);
    expect(denied.structure_level).toBe("none");
    expect(denied.error).toBeTruthy();
  });
});

describe("裁定 32 §3.1：已读到文档的失败，档位照实填", () => {
  it("查无结构完好文档 ⇒ full（旧口径谎报 plain_text，害 Agent 放弃整份文档）", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    const miss = await call(client, "smart_read_section", {
      path: STRUCTURED,
      heading: "查无此节",
      doc_version: doc.doc_version,
    });
    expect(miss.structure_level).toBe("full");
    expect(miss.error).toBeTruthy();
  });

  it("查无降级文档 ⇒ paragraphs（照实，不是无脑 full、也不是谎报 none）", async () => {
    const client = await setup();
    const doc = await outline(client, PROSE);
    expect(doc.structure_level).toBe("paragraphs"); // 前提：降级档位
    const miss = await call(client, "smart_read_section", {
      path: PROSE,
      section_line: 999_999,
      doc_version: doc.doc_version,
    });
    expect(miss.structure_level).toBe("paragraphs");
    expect(miss.error).toBeTruthy();
    // 降级档位照常出现 structure_level_reason（解释档位成因），与 error 各管各的
    expect(miss.structure_level_reason).toBeTruthy();
  });

  it("doc_version 不符 ⇒ 一律失败，档位是当前版本的真实档位（§7：软照读已删）", async () => {
    const client = await setup();
    await outline(client, STRUCTURED);
    const stale = await call(client, "smart_read_section", {
      path: STRUCTURED,
      section_line: 1,
      doc_version: "bogus-stamp",
    });
    expect(stale.payload).toBeNull();
    expect(stale.structure_level).toBe("full"); // 当前版本已解析在手 ⇒ 照实
    expect(stale.error).toBeTruthy();
  });
});

describe("裁定 32 §2.2：structure_level_reason 只解释档位", () => {
  it("成功响应：full 档不带 reason；paragraphs / none 档带 reason", async () => {
    const client = await setup();
    const full = await outline(client, STRUCTURED);
    expect(full.structure_level).toBe("full");
    expect(full.structure_level_reason).toBeUndefined();

    const paragraphs = await outline(client, PROSE);
    expect(paragraphs.structure_level).toBe("paragraphs");
    expect(paragraphs.structure_level_reason).toBeTruthy();
    expect(paragraphs.error).toBeUndefined(); // 成功响应不带 error

    // 空文件：当前唯一成功路径上的 none 场景，语义本就通（空文件没有任何结构）
    const none = await outline(client, EMPTY);
    expect(none.structure_level).toBe("none");
    expect(none.structure_level_reason).toBeTruthy();
    expect(none.error).toBeUndefined();
  });

  it("字段名已换干净：旧字段 mode / mode_reason 不再出现在任何响应里", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    const raw = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    expect(raw).not.toHaveProperty("mode");
    expect(raw).not.toHaveProperty("mode_reason");
    expect(raw).toHaveProperty("structure_level");
  });
});

describe("裁定 32 §5 验收：旧值域与旧字段不得残留在响应里", () => {
  it("三个工具的响应都不出现旧档位值", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    const sec = await call(client, "smart_read_section", {
      path: STRUCTURED,
      section_line: 1,
      doc_version: doc.doc_version,
    });
    const sea = await call(client, "smart_read_search", { path: STRUCTURED, query: "甲节" });
    const miss = await call(client, "smart_read_section", {
      path: STRUCTURED,
      heading: "查无此节",
      doc_version: doc.doc_version,
    });

    for (const env of [doc, sec, sea, miss]) {
      expect(["full", "paragraphs", "none"]).toContain(env.structure_level);
      const text = JSON.stringify(env);
      expect(text).not.toContain("plain_text");
      expect(text).not.toContain("degraded_summary");
      expect(text).not.toContain('"structured"');
    }
  });

  it("入参面已换名：line / upto 不再是参数（带旧参走 zod strict -32602）", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    // §6.1：line → section_line。带旧名走协议层错误，不进业务响应包装
    await expect(
      call(client, "smart_read_section", { path: STRUCTURED, line: 1, doc_version: doc.doc_version }),
    ).rejects.toThrow();
    // §6.2：upto 已删入参
    await expect(
      call(client, "smart_read_section", {
        path: STRUCTURED,
        section_line: 1,
        upto: 5,
        doc_version: doc.doc_version,
      }),
    ).rejects.toThrow();
    // 新名照常可用
    const ok = await call(client, "smart_read_section", {
      path: STRUCTURED,
      section_line: 1,
      doc_version: doc.doc_version,
    });
    expect(ok.structure_level).toBe("full");
  });

  it("§6.2：hint 里不再印 upto=（照抄即用的串不得含已删参数位）", async () => {
    const client = await setup();
    const doc = await outline(client, STRUCTURED);
    for (const h of doc.next_actions_hint ?? []) {
      expect(h).not.toContain("upto=");
    }
  });
});
