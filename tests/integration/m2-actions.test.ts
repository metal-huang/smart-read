/** M2 集成测试（PRD AC-1 / AC-2 / AC-3 主项）：真实 overview/read_section 走完整 MCP 链路。 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../../src/types.js";
import type { SectionWire } from "../../src/router.js";
import { createSmartReadServer } from "../../src/server.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const TMP = fileURLToPath(new URL("../.tmp/", import.meta.url));
const BIG_DOC = `${TMP}big-doc.md`;

async function setup() {
  const server = createSmartReadServer();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function callSmartRead(client: Client, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name: "smart_read", arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

interface OverviewPayload {
  file_meta: { path: string; total_tokens_estimate: number; token_estimate_method: string };
  structure: { total_sections: number; max_depth: number; tree: SectionWire[] };
  structure_quality?: { score: number; strategy_hint: string };
  reading_guide: string;
}

function flattenTree(tree: SectionWire[]): SectionWire[] {
  return tree.flatMap((n) => [n, ...flattenTree(n.children)]);
}

// 伪随机词表拼句：每句内容随 seed 变化，避免 BPE 对重复文本高度压缩导致 token 数虚低
const WORDS = [
  "platform", "pipeline", "throughput", "latency", "partition", "replica", "consensus", "gateway",
  "schema", "buffer", "throttle", "backfill", "checkpoint", "quorum", "segment", "compaction",
  "shard", "routing", "overflow", "drain", "ingest", "enrich", "archive", "replay",
];
function sentence(seed: number): string {
  const parts: string[] = [];
  for (let j = 0; j < 12; j++) parts.push(WORDS[(seed * 7 + j * 5) % WORDS.length]!);
  return `${parts.join(" ")}, batch ${seed}.`;
}
function paragraph(startSeed: number, count: number): string {
  return Array.from({ length: count }, (_, i) => sentence(startSeed + i)).join(" ");
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 三章 × 每章 2 节 × 每节 3 小节 + 一个巨型节（远超 3000 token 触发截断），总量约 2 万 token
  let seed = 0;
  const parts: string[] = ["# 平台总览\n", paragraph((seed += 6), 6) + "\n", "## 架构原则\n"];
  for (let i = 1; i <= 3; i++) parts.push(`### 原则${i}\n\n${paragraph((seed += 6), 8)}\n`);
  parts.push("## 巨型附录\n\n");
  for (let i = 0; i < 80; i++) parts.push(`${paragraph((seed += 6), 10)}\n\n`);
  for (const chapter of ["# 数据管道", "# 服务治理"]) {
    parts.push(`\n${chapter}\n\n${paragraph((seed += 6), 10)}\n`);
    for (const section of ["采集", "加工"]) {
      parts.push(`## ${section}\n\n${paragraph((seed += 6), 14)}\n`);
      for (let i = 1; i <= 3; i++) parts.push(`### ${section}方案${i}\n\n${paragraph((seed += 6), 14)}\n`);
    }
  }
  writeFileSync(BIG_DOC, parts.join("\n"), "utf8");
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("AC-1 结构文档全流程", () => {
  it("首次 overview 返回完整大纲树 + structure_quality，响应 token 远小于全文", async () => {
    const { client } = await setup();
    const envelope = await callSmartRead(client, { path: BIG_DOC });
    expect(envelope.mode).toBe("structured");
    const payload = envelope.payload as OverviewPayload;
    expect(payload.structure.total_sections).toBeGreaterThan(20);
    expect(payload.structure.max_depth).toBe(3);
    expect(payload.structure_quality!.score).toBeGreaterThanOrEqual(0.6);
    expect(envelope.token_estimate).toBeLessThan(payload.file_meta.total_tokens_estimate * 0.1);
    expect(["tiktoken", "heuristic"]).toContain(payload.file_meta.token_estimate_method);
  });

  it("read_section depth=0 内容边界对齐标题层级（AC-1 第 2 项）", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: BIG_DOC });
    const payload = overview.payload as OverviewPayload;
    const chapter = payload.structure.tree.find((n) => n.section_id === "s-数据管道")!;
    const rs = await callSmartRead(client, {
      path: BIG_DOC,
      action: "read_section",
      section_id: chapter.section_id,
      session_id: overview.session_id,
    });
    const content = (rs.payload as { content: string }).content;
    expect(content).toContain("# 数据管道");
    expect(content).not.toContain("## 采集\n"); // 子节内容不进入 depth=0
    expect(rs.mode).toBe("structured");
  });

  it("depth=1 含一级子节直接内容、不含二级内容；子节 token_estimate 与实际内容一致（叶节点）", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: BIG_DOC });
    const rs = await callSmartRead(client, {
      path: BIG_DOC,
      action: "read_section",
      section_id: "s-数据管道",
      depth: 1,
      session_id: overview.session_id,
    });
    const p = rs.payload as { content: string; children: Array<{ section_id: string; omitted: boolean }>; content_tokens: number };
    expect(p.content).toContain("## 采集\n");
    // depth=1 包含一级子节（采集/加工）的直接内容，但不包含二级（方案N）的内容
    expect(p.content).not.toContain("### 采集方案1\n\n");
    expect(p.children.every((c) => !c.omitted)).toBe(true);

    // 叶节点：大纲 token_estimate 与实读 content_tokens 完全一致（误差 < 15% 的特例=相等）
    const overview2 = await callSmartRead(client, { path: BIG_DOC, session_id: overview.session_id });
    const tree = flattenTree((overview2.payload as OverviewPayload).structure.tree);
    const leaf = tree.find((n) => n.section_id === "s-数据管道--采集--采集方案1")!;
    const rsLeaf = await callSmartRead(client, {
      path: BIG_DOC,
      action: "read_section",
      section_id: leaf.section_id,
      session_id: overview.session_id,
    });
    expect((rsLeaf.payload as { content_tokens: number }).content_tokens).toBe(leaf.token_estimate);
  });

  it("巨型节 >3000 token → 截断到段落边界，content_offset 循环续读拼接与原文全等（AC-1 第 4 项）", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: BIG_DOC });
    const session = overview.session_id;
    const tree = flattenTree((overview.payload as OverviewPayload).structure.tree);
    const giant = tree.find((n) => n.section_id === "s-平台总览--巨型附录")!;

    let offset: number | undefined = undefined;
    let assembled = "";
    let guard = 0;
    for (;;) {
      const rs = await callSmartRead(client, {
        path: BIG_DOC,
        action: "read_section",
        section_id: giant.section_id,
        session_id: session,
        ...(offset !== undefined ? { content_offset: offset } : {}),
      });
      const p = rs.payload as { content: string; truncated: boolean; next_content_offset: number | null };
      assembled += p.content;
      if (!p.truncated) break;
      offset = p.next_content_offset!;
      if (++guard > 200) throw new Error("续读未收敛");

      // 截断必须带续读 hint（反模式清单第 8 条守卫）
      expect((rs.next_actions_hint ?? []).some((h) => h.includes("content_offset="))).toBe(true);
    }
    // 期望原文 = 文件中该节行范围切片（与 sliceLines 语义一致：仅去掉行尾换行）
    const fileLines = readFileSync(BIG_DOC, "utf8").split("\n");
    const [startLine, endLine] = giant.line_range;
    const expected = fileLines.slice(startLine - 1, endLine).join("\n");
    expect(assembled).toBe(expected);
  });

  it("同一会话两次 overview → 全部 section_id 完全一致（AC-1 第 5 项）", async () => {
    const { client } = await setup();
    const a = await callSmartRead(client, { path: BIG_DOC });
    const b = await callSmartRead(client, { path: BIG_DOC, session_id: a.session_id });
    const ids = (e: Envelope) => flattenTree((e.payload as OverviewPayload).structure.tree).map((n) => n.section_id).sort();
    expect(ids(b)).toEqual(ids(a));
  });
});

describe("AC-2 会话状态与缓存失效", () => {
  it("status 返回 read_history 与 current_focus", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: BIG_DOC });
    await callSmartRead(client, { path: BIG_DOC, action: "read_section", section_id: "s-数据管道", session_id: overview.session_id });
    await callSmartRead(client, { path: BIG_DOC, action: "read_section", section_id: "s-服务治理", session_id: overview.session_id });
    const status = await callSmartRead(client, { path: BIG_DOC, action: "status", session_id: overview.session_id });
    const doc = (status.payload as { documents: Array<{ read_history: string[]; current_focus?: string }> }).documents[0]!;
    expect(doc.read_history).toEqual(["s-数据管道", "s-服务治理"]);
    expect(doc.current_focus).toBe("s-服务治理");
  });

  it("文件被外部修改 → 重新解析 + notices 提示，且末尾追加不改变原有 id", async () => {
    const { client } = await setup();
    const first = await callSmartRead(client, { path: BIG_DOC });
    const idsBefore = flattenTree((first.payload as OverviewPayload).structure.tree).map((n) => n.section_id);
    // 末尾追加（mtime 变化）
    writeFileSync(BIG_DOC, readFileSync(BIG_DOC, "utf8") + "\n# 追加章节\n\n新增内容。\n", "utf8");
    const second = await callSmartRead(client, { path: BIG_DOC, session_id: first.session_id });
    expect(second.notices?.join()).toContain("重新解析");
    const treeAfter = flattenTree((second.payload as OverviewPayload).structure.tree);
    expect(treeAfter.map((n) => n.section_id)).toEqual([...idsBefore, "s-追加章节"]);
  });

  it("同一个 session_id 复用、LRU 文档桶登记", async () => {
    const { client } = await setup();
    const first = await callSmartRead(client, { path: BIG_DOC });
    const second = await callSmartRead(client, { path: `${FIXTURES}structured-3-levels.md`, session_id: first.session_id });
    expect(second.session_id).toBe(first.session_id);
    const status = await callSmartRead(client, { path: BIG_DOC, action: "status", session_id: first.session_id });
    expect((status.payload as { documents: unknown[] }).documents).toHaveLength(2);
  });
});

describe("AC-3 降级路径（M2 已覆盖部分）", () => {
  it("无标题散文 → degraded_summary，chunk 可读，mode_reason 非空", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: `${FIXTURES}no-heading-prose.md` });
    expect(overview.mode).toBe("degraded_summary");
    expect(overview.mode_reason).toContain("段落分组");
    const chunk = await callSmartRead(client, {
      path: `${FIXTURES}no-heading-prose.md`,
      action: "read_section",
      section_id: "chunk-1",
      session_id: overview.session_id,
    });
    expect((chunk.payload as { content: string }).content.length).toBeGreaterThan(0);
  });

  it("空文件 → Level 2 plain_text 响应，不抛异常", async () => {
    const { client } = await setup();
    const envelope = await callSmartRead(client, { path: `${FIXTURES}empty.md` });
    expect(envelope.mode).toBe("plain_text");
    expect(envelope.mode_reason).toBeTruthy();
  });

  it("read_section 未知 section_id → in-band plain_text 信封，不抛异常", async () => {
    const { client } = await setup();
    const overview = await callSmartRead(client, { path: `${FIXTURES}structured-3-levels.md` });
    const rs = await callSmartRead(client, {
      path: `${FIXTURES}structured-3-levels.md`,
      action: "read_section",
      section_id: "s-不存在的章节",
      session_id: overview.session_id,
    });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("不存在");
  });
});
