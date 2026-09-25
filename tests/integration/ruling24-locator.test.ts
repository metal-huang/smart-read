/**
 * 裁定 24 的定位器契约（DESIGN 章节定位把手改判 §6）：把手是目录那一行本身。
 * 钉的是三态各一态 + 三种单把手写法 + 同名歧义不猜——旧契约里"行号 + 文档号成对"的四条断言在此作废。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { SessionManager } from "../../src/session/sessionManager.js";
import { outlineEntries } from "../helpers/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/ruling24/", import.meta.url));
const DOC = `${TMP}locator.md`;
/** 首标题前有散文、末尾有无标题散文、中间有一对同名节 */
const BODY = [
  "开头两句散文，故意落在首个标题之前，用来制造查无区。",
  "第二句。",
  "",
  "# 安装指南",
  "正文甲。",
  "",
  "## 2.1 配置",
  "配置第一段。",
  "配置第二段。",
  "",
  "# 运行",
  "正文乙。",
  "",
  "## 2.1 配置",
  "这是第二个同名节的正文，与上面那节靠行号区分。",
  "",
  "末尾还有两行不属于任何标题的散文。",
  "它会被最后一节吸收。",
].join("\n");

async function setup() {
  const server = createSmartReadServer(new SessionManager({ configPath: join(TMP, "absent-config.json") }));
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

const contentOf = (env: Envelope): string => (env.payload as { content?: string }).content ?? "";

/** 目录条目（含标题与 {起-止}），测试手里的线索与 Agent 看到的完全一样 */
async function toc(client: Client, session?: string) {
  const env = await call(client, "smart_read_outline", { path: DOC, ...(session ? { session_id: session } : {}) });
  const structure = (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;
  return { env, entries: outlineEntries(structure) };
}

const byTitle = (entries: OutlineEntry[], title: string): OutlineEntry => entries.find((e) => e.title.includes(title))!;

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC, BODY, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("裁定 24：三种单把手写法读到同一节", () => {
  it("只给行号（旧契约下缺 document_id 会被 -32602 拒掉）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const target = byTitle(entries, "2.1 配置");
    const rs = await call(client, "smart_read_section", {
      line: target.line_range[0],
      session_id: env.session_id,
    });
    expect(rs.mode).toBe("structured");
    expect(contentOf(rs)).toContain("配置第一段");
  });

  it("只给标题（不带行号、不带 document_id）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const target = byTitle(entries, "安装指南");
    const byHeading = await call(client, "smart_read_section", {
      heading: "# 安装指南",
      session_id: env.session_id,
    });
    const byLine = await call(client, "smart_read_section", {
      line: target.line_range[0],
      session_id: env.session_id,
    });
    expect(contentOf(byHeading)).toContain("正文甲");
    // 两种写法读到的是同一节的逐字内容
    expect(contentOf(byHeading)).toBe(contentOf(byLine));
  });

  it("整行照抄：标题 + 行号范围，三者一致时不该出现任何 notices", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const target = byTitle(entries, "安装指南");
    const rs = await call(client, "smart_read_section", {
      heading: "# 安装指南",
      line: target.line_range[0],
      upto: target.line_range[1],
      session_id: env.session_id,
    });
    expect(contentOf(rs)).toContain("正文甲");
    expect(rs.notices ?? []).toEqual([]);
  });
});

describe("裁定 24：三态", () => {
  it("漂移：文件被改过、旧坐标配旧凭证 → 照读该节并在 notices 报出新坐标", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const target = byTitle(entries, "运行");
    const [oldStart, oldEnd] = target.line_range;
    // 在文件头部插三行，让后面所有节的坐标整体下移（真实的外部改动，不是造出来的假坐标）
    writeFileSync(DOC, `插入一\n插入二\n插入三\n${readFileSync(DOC, "utf8")}`, "utf8");
    const rs = await call(client, "smart_read_section", {
      heading: "# 运行",
      line: oldStart,
      upto: oldEnd,
      document_id: env.document_id,
      session_id: env.session_id,
    });
    expect(rs.mode).toBe("structured");
    expect(contentOf(rs)).toContain("正文乙");
    const joined = (rs.notices ?? []).join("；");
    expect(joined).toContain(`第 ${oldStart} 行`);
    expect(joined).toContain("已按新坐标返回");
    expect(joined).toContain("document_id=");
    writeFileSync(DOC, BODY, "utf8");
  });

  it("查无：行号落在首个标题之前的空白区 → 失败信封给人话与最小合法起始行", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const rs = await call(client, "smart_read_section", { line: 1, session_id: env.session_id });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("不落在");
    expect(rs.mode_reason).toContain(`最小合法起始行是 ${entries[0]!.line_range[0]}`);
    expect((rs.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);
  });

  it("查无：标题在目录里根本没有 → 给相近候选，绝不替调用方猜一节出来", async () => {
    const { client } = await setup();
    const { env } = await toc(client);
    const rs = await call(client, "smart_read_section", { heading: "部署", session_id: env.session_id });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("没有匹配的节");
    expect(contentOf(rs)).toBe("");
  });

  it("歧义：同名两节且不给行号 → 回候选清单不猜；带上行号即消歧", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const dup = entries.filter((e) => e.title.includes("2.1 配置"));
    expect(dup).toHaveLength(2);
    const ambiguous = await call(client, "smart_read_section", { heading: "2.1 配置", session_id: env.session_id });
    expect(ambiguous.mode).toBe("plain_text");
    expect(ambiguous.mode_reason).toContain("命中 2 个同名节");
    const second = await call(client, "smart_read_section", {
      heading: "2.1 配置",
      line: dup[1]!.line_range[0],
      session_id: env.session_id,
    });
    expect(contentOf(second)).toContain("这是第二个同名节的正文");
  });
});

describe("裁定 24：hint 与入参一样只含目录上抄得到的值", () => {
  it("section 响应的续读/下钻 hint 不再要求 document_id", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client);
    const rs = await call(client, "smart_read_section", {
      heading: entries[0]!.title.trim(),
      session_id: env.session_id,
    });
    const hints = rs.next_actions_hint ?? [];
    for (const h of hints.filter((x) => x.startsWith("smart_read_section("))) {
      expect(h).not.toContain("document_id");
      expect(h).toMatch(/line=\d+, upto=\d+/);
    }
  });
});
