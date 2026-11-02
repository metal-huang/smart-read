/**
 * 裁定 30（2026-10-02）集成测试：CAS 版本戳闭环。
 * 钉子矩阵：戳一致才说「文件版本没变」；戳不符一律业务失败 + 不归因措辞（不点名戳值、两种可能都摆上）；
 * 戳不符 + content_offset ⇒ 游标作废 in-band 响应包装（绝不拿旧游标切新版本）；
 * 目录续读带戳、戳不符 ⇒ 从第一页重取；分层戳——mtime 恰整秒的粗粒度盘升级全文哈希，
 * 同尺寸、同 mtime 的内容改写照样被检出。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { outlineEntries } from "../../tools/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/r30/", import.meta.url));
const SIMPLE_DOC = join(TMP, "simple.md");
const LONG_SEC_DOC = join(TMP, "long-section.md");
const BIG_OUTLINE_DOC = join(TMP, "big-outline.md");
const WHOLE_SEC_DOC = join(TMP, "whole-second.md");

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(SIMPLE_DOC, "# Alpha\n\n正文甲。\n\n# Beta\n\n正文乙。\n", "utf8");
  // 单节正文超过 sectionByteBudget（6000）：section 截断出 content_offset 游标
  writeFileSync(
    LONG_SEC_DOC,
    `# 长节\n\n${Array.from({ length: 1200 }, (_, i) => `第 ${i} 行填充文字填充文字填充文字`).join("\n\n")}\n`,
    "utf8",
  );
  // 2100 个二层节：越过 outlineWindowMaxLines（2000），目录分页出 outline_from_line
  writeFileSync(BIG_OUTLINE_DOC, Array.from({ length: 2100 }, (_, i) => `## S${i}\n\nx\n`).join("\n"), "utf8");
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "r30-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const outline = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path, ...extra });
const section = (client: Client, path: string, args: Record<string, unknown>) =>
  call(client, "smart_read_section", { path, ...args });

beforeAll(writeDocs);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("裁定 32 §7：同戳坐标照读、戳不符一律业务失败", () => {
  it("戳一致 ⇒ 坐标对不上时明说「文件版本没变——你带的版本戳与当前一致」", async () => {
    const client = await setup();
    const opened = await outline(client, SIMPLE_DOC);
    // Alpha 实际起于第 1 行，故意带 section_line=3（落在节内但不是起始行）触发坐标校验
    const rs = await section(client, SIMPLE_DOC, {
      heading: "Alpha",
      section_line: 3,
      doc_version: opened.doc_version,
    });
    expect((rs.payload as { content: string }).content).toContain("# Alpha");
    expect(rs.notices?.join()).toContain("file version is unchanged because doc_version matches the current version");
  });

  it("戳不符 ⇒ 一律回业务失败（裁定 32 §7 删掉软照读）：不归因措辞保留，不点名戳值", async () => {
    const client = await setup();
    const rs = await section(client, SIMPLE_DOC, { heading: "Alpha", doc_version: "bogus-stamp" });
    // 旧口径会拿当前版本照读、只在 notices 里报一句；§7 起一律拒读——拿旧坐标切新版本本就不该允许
    expect(rs.payload).toBeNull();
    expect(rs.error).toContain("doc_version does not match the current version");
    expect(rs.error).toContain("may belong to another document");
    // 失败响应必带 error（裁定 32 §2.2：error 的有无是判定失败的唯一依据）
    expect(rs.error).toBeTruthy();
    // 不许下「文件版本没变」的版本断言（那是只有戳一致才有资格说的真话）
    expect(rs.error).not.toContain("file version is unchanged");
    // 文档已解析在手 ⇒ 档位照实填 full，不再谎报 none（§3.1）
    expect(rs.structure_level).toBe("full");
    expect(rs.structure_level_reason).toBeUndefined();
  });
});

describe("裁定 32 §7：戳不符一律失败（改判裁定 30 的软照读分叉；游标作废并入此族）", () => {
  it("戳不符 + 旧 content_offset ⇒ 失败响应拒读，档位照实为 full；戳一致时同一游标照常续读", async () => {
    const client = await setup();
    const opened = await outline(client, LONG_SEC_DOC);
    const first = await section(client, LONG_SEC_DOC, { heading: "长节", doc_version: opened.doc_version });
    const firstPayload = first.payload as { truncated: boolean; next_content_offset: number | null; content: string };
    expect(firstPayload.truncated).toBe(true);
    const offset = firstPayload.next_content_offset;
    expect(offset).toBeGreaterThan(0);

    // 戳不符 ⇒ 一律失败（§7）：绝不拿旧游标切新版本，协议层不抛错
    const stale = await section(client, LONG_SEC_DOC, {
      heading: "长节",
      content_offset: offset,
      doc_version: "bogus-stamp",
    });
    expect(stale.structure_level).toBe("full"); // 文档已读 ⇒ 档位照实（裁定 32 §3.1）
    expect(stale.payload).toBeNull();
    expect(stale.error).toContain("doc_version does not match the current version");
    // 重取目录的可抄路径（首页是发戳方，outline_hint 不印 doc_version——它由重取那一步回带）
    expect((stale.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);

    // 对照：戳一致时同一游标照常续读
    const cont = await section(client, LONG_SEC_DOC, {
      heading: "长节",
      content_offset: offset,
      doc_version: opened.doc_version,
    });
    expect(cont.structure_level).toBe("full");
    expect((cont.payload as { content: string }).content.length).toBeGreaterThan(0);
  });
});

describe("裁定 30：目录分页带戳", () => {
  it("续读戳不符 ⇒ in-band 信让它从第一页重取；戳一致 ⇒ 正常翻页", async () => {
    const client = await setup();
    const first = await outline(client, BIG_OUTLINE_DOC);
    const structure = first.payload as {
      structure: { truncated: boolean; next_outline_from_line: number | null; remaining_entries: number };
    };
    expect(structure.structure.truncated).toBe(true);
    const fromLine = structure.structure.next_outline_from_line;
    expect(fromLine).not.toBeNull();

    const stale = await outline(client, BIG_OUTLINE_DOC, {
      outline_from_line: fromLine,
      doc_version: "bogus-stamp",
    });
    expect(stale.structure_level).toBe("full"); // 文档已读 ⇒ 档位照实（裁定 32 §3.1 第 3 项）
    expect(stale.payload).toBeNull();
    expect(stale.error).toContain("outline continuation cursor is invalid");
    expect(stale.error).toContain("restart from the first window");

    const next = await outline(client, BIG_OUTLINE_DOC, {
      outline_from_line: fromLine,
      doc_version: first.doc_version,
    });
    expect(next.structure_level).toBe("full");
    // remaining_entries 是裁定 22③「怕丢尾巴用数字解决」的对外承诺：每一页都钉等式
    // 「总条数 − 已交付条数」（≥0 是平凡真——实现把它算成总条数也照过，这条就是防那个的）；
    // 尾页（truncated=false）必须钉 0。
    type Page = {
      total_sections: number;
      truncated: boolean;
      next_outline_from_line: number | null;
      remaining_entries: number;
      presentation: { encoding: string };
      outline?: string;
    };
    const pageOf = (e: Envelope) => (e.payload as { structure: Page }).structure;
    const total = pageOf(first).total_sections;
    let delivered = outlineEntries(pageOf(first)).length;
    expect(pageOf(first).remaining_entries).toBe(total - delivered);
    let page = pageOf(next);
    delivered += outlineEntries(page).length;
    expect(page.remaining_entries).toBe(total - delivered);
    while (page.truncated) {
      page = pageOf(
        await outline(client, BIG_OUTLINE_DOC, {
          outline_from_line: page.next_outline_from_line!,
          doc_version: first.doc_version,
        }),
      );
      delivered += outlineEntries(page).length;
      expect(page.remaining_entries).toBe(total - delivered);
    }
    expect(page.truncated).toBe(false);
    expect(page.remaining_entries).toBe(0);
  });
});

describe("裁定 30：分层戳", () => {
  it("mtime 恰整秒（粗粒度盘）⇒ 同尺寸、同 mtime 的内容改写照样被检出（全文哈希材料）", async () => {
    const client = await setup();
    // 恰整秒的 mtime：FAT32 两秒一跳 / 1 秒网络盘存不出小数 ⇒ 精度不可信 ⇒ 戳必须升级内容哈希
    const wholeSecond = new Date(1700000000000);
    writeFileSync(WHOLE_SEC_DOC, "# 整秒\n\n甲甲甲甲甲甲甲甲\n", "utf8");
    utimesSync(WHOLE_SEC_DOC, wholeSecond, wholeSecond);
    const before = await outline(client, WHOLE_SEC_DOC);

    // 同尺寸改写 + mtime 压回同一整秒：mtime+size 材料必然漏检，内容哈希必须检出
    writeFileSync(WHOLE_SEC_DOC, "# 整秒\n\n乙乙乙乙乙乙乙乙\n", "utf8");
    utimesSync(WHOLE_SEC_DOC, wholeSecond, wholeSecond);
    const after = await outline(client, WHOLE_SEC_DOC);
    expect(after.doc_version).not.toBe(before.doc_version);

    // 旧戳下钻 ⇒ 戳不符失败（裁定 32 §7；证明新戳已生效，而不是缓存里躺着的旧版本）
    const rs = await section(client, WHOLE_SEC_DOC, { heading: "整秒", doc_version: before.doc_version });
    expect(rs.payload).toBeNull();
    expect(rs.error).toContain("doc_version does not match the current version");
    // 拿新戳读得到改后的内容（乙乙乙乙）
    const fresh = await section(client, WHOLE_SEC_DOC, { heading: "整秒", doc_version: after.doc_version });
    expect((fresh.payload as { content: string }).content).toContain("乙乙乙乙");
  });
});
