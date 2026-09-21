/**
 * M2 集成测试（PRD AC-1 / AC-2 / AC-3 主项）：真实 outline/section/status 走完整 MCP 链路。
 * M2.5 第 0 步起按裁定 9 走四语义工具；另覆盖裁定 10 / PRD §3.1.5 跨工具文档解析三规则。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import type { SectionWire } from "../../src/router.js";
import { createSmartReadServer } from "../../src/server.js";
import { estimateTokens } from "../../src/tokenEstimator.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const TMP = fileURLToPath(new URL("../.tmp/", import.meta.url));
const BIG_DOC = `${TMP}big-doc.md`;
const DUP_A = `${TMP}dup-a.md`;
const DUP_B = `${TMP}dup-b.md`;

async function setup() {
  const server = createSmartReadServer();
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

const outline = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path, ...extra });
const section = (client: Client, sectionId: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_section", { section_id: sectionId, ...extra });
const search = (client: Client, query: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_search", { query, ...extra });
const status = (client: Client, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_status", extra);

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
    for (const sectionTitle of ["采集", "加工"]) {
      parts.push(`## ${sectionTitle}\n\n${paragraph((seed += 6), 14)}\n`);
      for (let i = 1; i <= 3; i++) parts.push(`### ${sectionTitle}方案${i}\n\n${paragraph((seed += 6), 14)}\n`);
    }
  }
  writeFileSync(BIG_DOC, parts.join("\n"), "utf8");

  // §3.1.5 规则 1：两份文档含完全相同的标题路径 → section_id 字面量相同，唯一性是 (文档, id) 二元组
  for (const [file, mark] of [["dup-a.md", "甲"], ["dup-b.md", "乙"]] as const) {
    writeFileSync(
      `${TMP}${file}`,
      `# 共享标题\n\n${mark}的引言内容。\n\n## 同名小节\n\n${mark}的子节内容。\n`,
      "utf8",
    );
  }
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("AC-1 结构文档全流程", () => {
  it("首次 outline 返回完整大纲树 + structure_quality，响应 token 远小于全文", async () => {
    const { client } = await setup();
    const envelope = await outline(client, BIG_DOC);
    expect(envelope.mode).toBe("structured");
    const payload = envelope.payload as OverviewPayload;
    expect(payload.structure.total_sections).toBeGreaterThan(20);
    expect(payload.structure.max_depth).toBe(3);
    expect(payload.structure_quality!.score).toBeGreaterThanOrEqual(0.6);
    // 信封的 token_estimate 走字符数/4 启发式（设计 §3.2-3），不参与预算决策；
    // AC-1 的"响应远小于全文"两侧须同计量口径，故响应体在测试内离线精确编码
    const exactResponse = estimateTokens(JSON.stringify(envelope.payload));
    expect(exactResponse).toBeLessThan(payload.file_meta.total_tokens_estimate * 0.1);
    expect(envelope.token_estimate).toBeGreaterThan(0);
    expect(["tiktoken", "heuristic"]).toContain(payload.file_meta.token_estimate_method);
  });

  it("大纲子树估算与 depth 实读内容误差 <15%（AC-1 第 3 项，自底向上求和的精度守卫）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const session = opened.session_id;
    // 选一个"子节点全为叶子"的节：depth=1 即覆盖其整棵子树，实读量可与子树估算直接对账
    const node = flattenTree((opened.payload as OverviewPayload).structure.tree).find(
      (n) => n.section_id === "s-数据管道--采集",
    )!;
    expect(node.children.every((c) => c.children.length === 0)).toBe(true);
    const rs = await section(client, node.section_id, { depth: 1, session_id: session });
    const read = (rs.payload as { content_tokens: number }).content_tokens;
    expect(Math.abs(read - node.token_estimate) / node.token_estimate).toBeLessThan(0.15);
  });

  it("section depth=0 内容边界对齐标题层级（AC-1 第 2 项）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const payload = opened.payload as OverviewPayload;
    const chapter = payload.structure.tree.find((n) => n.section_id === "s-数据管道")!;
    const rs = await section(client, chapter.section_id, { session_id: opened.session_id });
    const content = (rs.payload as { content: string }).content;
    expect(content).toContain("# 数据管道");
    expect(content).not.toContain("## 采集\n"); // 子节内容不进入 depth=0
    expect(rs.mode).toBe("structured");
  });

  it("depth=1 含一级子节直接内容、不含二级内容；子节 token_estimate 与实际内容一致（叶节点）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const rs = await section(client, "s-数据管道", { depth: 1, session_id: opened.session_id });
    const p = rs.payload as { content: string; children: Array<{ section_id: string; omitted: boolean }>; content_tokens: number };
    expect(p.content).toContain("## 采集\n");
    // depth=1 包含一级子节（采集/加工）的直接内容，但不包含二级（方案N）的内容
    expect(p.content).not.toContain("### 采集方案1\n\n");
    expect(p.children.every((c) => !c.omitted)).toBe(true);

    // 叶节点：大纲 token_estimate 与实读 content_tokens 完全一致（误差 < 15% 的特例=相等）
    const opened2 = await outline(client, BIG_DOC, { session_id: opened.session_id });
    const tree = flattenTree((opened2.payload as OverviewPayload).structure.tree);
    const leaf = tree.find((n) => n.section_id === "s-数据管道--采集--采集方案1")!;
    const rsLeaf = await section(client, leaf.section_id, { session_id: opened.session_id });
    expect((rsLeaf.payload as { content_tokens: number }).content_tokens).toBe(leaf.token_estimate);
  });

  it("巨型节 >3000 token → 截断到段落边界，content_offset 循环续读拼接与原文全等（AC-1 第 4 项）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const session = opened.session_id;
    const tree = flattenTree((opened.payload as OverviewPayload).structure.tree);
    const giant = tree.find((n) => n.section_id === "s-平台总览--巨型附录")!;

    let offset: number | undefined = undefined;
    let assembled = "";
    let guard = 0;
    for (;;) {
      const rs = await section(client, giant.section_id, {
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

  it("同一会话两次 outline → 全部 section_id 完全一致（AC-1 第 5 项）", async () => {
    const { client } = await setup();
    const a = await outline(client, BIG_DOC);
    const b = await outline(client, BIG_DOC, { session_id: a.session_id });
    const ids = (e: Envelope) => flattenTree((e.payload as OverviewPayload).structure.tree).map((n) => n.section_id).sort();
    expect(ids(b)).toEqual(ids(a));
  });
});

describe("AC-2 会话状态与缓存失效", () => {
  it("status 返回 read_history 与 current_focus", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const session = opened.session_id;
    await section(client, "s-数据管道", { session_id: session });
    await section(client, "s-服务治理", { session_id: session });
    const st = await status(client, { session_id: session });
    const doc = (st.payload as { documents: Array<{ read_history: string[]; current_focus?: string }> }).documents[0]!;
    expect(doc.read_history).toEqual(["s-数据管道", "s-服务治理"]);
    expect(doc.current_focus).toBe("s-服务治理");
  });

  it("文件被外部修改 → 重新解析 + notices 提示，且末尾追加不改变原有 id", async () => {
    const { client } = await setup();
    const first = await outline(client, BIG_DOC);
    const idsBefore = flattenTree((first.payload as OverviewPayload).structure.tree).map((n) => n.section_id);
    // 末尾追加（mtime 变化）
    writeFileSync(BIG_DOC, readFileSync(BIG_DOC, "utf8") + "\n# 追加章节\n\n新增内容。\n", "utf8");
    const second = await outline(client, BIG_DOC, { session_id: first.session_id });
    expect(second.notices?.join()).toContain("重新解析");
    const treeAfter = flattenTree((second.payload as OverviewPayload).structure.tree);
    expect(treeAfter.map((n) => n.section_id)).toEqual([...idsBefore, "s-追加章节"]);
    // 旧版本条目不留存：status 对同一路径只回一条（F2）
    const st = await status(client, { session_id: first.session_id });
    const docs = (st.payload as { documents: Array<{ path: string }> }).documents;
    expect(docs).toHaveLength(1);
    expect(docs[0]!.path).toBe(resolve(BIG_DOC));
    // 焦点指向新版本：不带 path 的 section 仍可用
    const rs = await section(client, "s-追加章节", { session_id: first.session_id });
    expect((rs.payload as { content: string }).content).toContain("# 追加章节");
  });

  it("同一个 session_id 复用、LRU 文档桶登记", async () => {
    const { client } = await setup();
    const first = await outline(client, BIG_DOC);
    const second = await outline(client, `${FIXTURES}structured-3-levels.md`, { session_id: first.session_id });
    expect(second.session_id).toBe(first.session_id);
    const st = await status(client, { session_id: first.session_id });
    expect((st.payload as { documents: unknown[] }).documents).toHaveLength(2);
  });
});

describe("AC-3 降级路径（M2 已覆盖部分）", () => {
  it("无标题散文 → degraded_summary，chunk 可读，mode_reason 非空", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}no-heading-prose.md`);
    expect(opened.mode).toBe("degraded_summary");
    expect(opened.mode_reason).toContain("段落分组");
    const chunk = await section(client, "chunk-1", { session_id: opened.session_id });
    expect((chunk.payload as { content: string }).content.length).toBeGreaterThan(0);
  });

  it("空文件 → Level 2 plain_text 响应，不抛异常", async () => {
    const { client } = await setup();
    const envelope = await outline(client, `${FIXTURES}empty.md`);
    expect(envelope.mode).toBe("plain_text");
    expect(envelope.mode_reason).toBeTruthy();
  });

  it("section 未知 section_id → in-band plain_text 信封，不抛异常", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}structured-3-levels.md`);
    const rs = await section(client, "s-不存在的章节", { session_id: opened.session_id });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("不存在");
  });
});

describe("§3.1.5 跨工具文档解析三规则（裁定 10）", () => {
  it("规则 1：同名标题路径在两份文档里各自解析，互不串台", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const b = await outline(client, DUP_B);
    const idA = flattenTree((a.payload as OverviewPayload).structure.tree)[0]!.section_id;
    const idB = flattenTree((b.payload as OverviewPayload).structure.tree)[0]!.section_id;
    // id 字面量相同（内容寻址、不含文档信息），故唯一性必须是二元组
    expect(idA).toBe(idB);
    expect(a.document_id).not.toBe(b.document_id);

    const rsA = await section(client, idA, { path: DUP_A, session_id: a.session_id });
    const rsB = await section(client, idB, { path: DUP_B, session_id: a.session_id });
    expect((rsA.payload as { content: string }).content).toContain("甲的引言内容");
    expect((rsB.payload as { content: string }).content).toContain("乙的引言内容");
  });

  it("规则 2：不带 path 在焦点文档内解析；带 path 锚定并更新焦点", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const session = a.session_id;
    const id = flattenTree((a.payload as OverviewPayload).structure.tree)[0]!.section_id;

    // 焦点 = A
    expect((await section(client, id, { session_id: session })).document_id).toBe(a.document_id);
    // 锚定 B：焦点随之更新，后续不带 path 的调用落在 B
    const b = await outline(client, DUP_B, { session_id: session });
    const anchored = await section(client, id, { path: DUP_B, session_id: session });
    expect(anchored.document_id).toBe(b.document_id);
    const after = await section(client, id, { session_id: session });
    expect(after.document_id).toBe(b.document_id);
    expect((after.payload as { content: string }).content).toContain("乙的引言内容");
    // 焦点不跨会话：新会话无焦点
    const fresh = await section(client, id);
    expect(fresh.mode).toBe("plain_text");
  });

  it("规则 3：section_id 不在焦点文档内 → in-band 信封并列出会话内文档清单（协议层不报错）", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const session = a.session_id;
    await outline(client, DUP_B, { session_id: session });
    const rs = await section(client, "s-根本不存在", { session_id: session });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("不存在");
    const payload = rs.payload as { requested_section_id: string; documents: Array<{ path: string; title: string }> };
    expect(payload.requested_section_id).toBe("s-根本不存在");
    expect(payload.documents.map((d) => d.path).sort()).toEqual([DUP_A, DUP_B].sort());
    expect(payload.documents.every((d) => d.title.length > 0)).toBe(true);
    // hint 指向真工具名，Agent 可据此带 path 重试
    expect((rs.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);
    expect((rs.next_actions_hint ?? []).some((h) => h.includes("path='"))).toBe(true);
  });

  it("规则 3：会话内无焦点文档 → in-band 信封提示先开文档，不抛异常", async () => {
    const { client } = await setup();
    const rs = await section(client, "s-共享标题");
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("焦点文档");
    expect((rs.payload as { documents: unknown[] }).documents).toHaveLength(0);
    const hit = await search(client, "共享标题");
    expect(hit.mode).toBe("plain_text");
  });

  it("search 默认焦点文档（v1 不做跨文档搜索）", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const session = a.session_id;
    const b = await outline(client, DUP_B, { session_id: session });
    const hit = await search(client, "共享标题", { session_id: session });
    expect(hit.document_id).toBe(b.document_id);
    expect(hit.notices?.join()).toContain("M4");
  });

  it("status 不带 session_id → 回最近会话", async () => {
    const { client } = await setup();
    const opened = await outline(client, DUP_A);
    const st = await status(client);
    expect(st.session_id).toBe(opened.session_id);
    expect((st.payload as { documents: unknown[] }).documents).toHaveLength(1);
  });
});
