/**
 * M2 集成测试（PRD AC-1 / AC-2 / AC-3 主项）：真实 outline/section/status 走完整 MCP 链路。
 * M2.5 第 0 步按裁定 9 走四语义工具，B 组起大纲受 overviewTokenBudget 封顶（翻页契约见 AC-1）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { SessionManager } from "../../src/session/sessionManager.js";
import { estimateHeuristic, estimateTokens } from "../../src/tokenEstimator.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries, parseCsv } from "../helpers/csv.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
/** 独占子目录：afterAll 会整棵删掉 TMP，与本根平级的其它套件（如 unit/accessPolicy 的 .tmp/policy）不能被连带清走 */
const TMP = fileURLToPath(new URL("../.tmp/m2/", import.meta.url));
const BIG_DOC = `${TMP}big-doc.md`;
const DUP_A = `${TMP}dup-a.md`;
const DUP_B = `${TMP}dup-b.md`;
const DEEP_RAMBLING = `${TMP}deep-rambling.md`;
const HOSTILE_DOC = `${TMP}hostile-titles.md`;
/** 大纲必然超一窗的文档（翻页契约的用例载体）：BIG_DOC 经 C 组瘦身后单窗即装得下，不适合验翻页 */
const MANY_DOC = `${TMP}many-sections.md`;
/** 无标题长散文：降级分段粒度的端到端载体（设计 §5.2） */
const PROSE_DOC = `${TMP}prose-long.md`;
/** 含单个超预算巨型段落的无标题散文：超大块独占一组 + 续读闭环的载体（设计 §5.2-2） */
const HUGE_PROSE_DOC = `${TMP}prose-huge-block.md`;
/** 超过大小上限的文档（G2 的用例载体，配 1KB 上限的配置使用） */
const OVERSIZE_DOC = `${TMP}oversize.md`;
/** 名片区原文超字符上限的文档（2026-09-22 裁定"原文整段也给"的截断护栏载体） */
const HUGE_FM_DOC = `${TMP}frontmatter-huge.md`;
/** 90 节 / 三层的大目录：骨架折叠门槛之上的端到端载体（2026-09-22 裁定"大文档先给骨架"） */
const SKELETON_DOC = `${TMP}skeleton-doc.md`;
/** BOM 用码点构造，免得源码里藏一个看不见的字符 */
const BOM = String.fromCharCode(0xfeff);

/** 写一份临时配置文件供 G3 用例使用（AccessPolicy 的载体） */
function writeConfig(name: string, body: string): string {
  const p = `${TMP}${name}.json`;
  writeFileSync(p, body, "utf8");
  return p;
}

async function setup(manager?: SessionManager) {
  // 默认给一个不存在的配置文件路径：用例绝不能受开发者本人的 ~/.smartread/config.json 影响
  const server = createSmartReadServer(manager ?? new SessionManager({ configPath: join(TMP, "absent-config.json") }));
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

const section = (client: Client, sectionId: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_section", { section_id: sectionId, ...extra });
const search = (client: Client, query: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_search", { query, ...extra });
const status = (client: Client, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_status", extra);

interface OutlinePayload {
  file_meta: {
    path: string;
    total_tokens_estimate: number;
    token_estimate_method: string;
  };
  /** 裁定 19：名片与大纲在响应体里分家，与 file_meta/structure 平级 */
  frontmatter?: {
    fields: Record<string, string>;
    raw?: string;
    raw_omitted_chars: number;
  };
  structure: {
    total_sections: number;
    max_depth: number;
    truncated: boolean;
    next_outline_offset: number | null;
    presentation: { form: "tree" | "compact" | "flattened"; folded_below_level: number | null; encoding: "rows" | "json" };
    /** OutlineEntry[] 或行式 CSV 文本，由 presentation.encoding 区分 */
    tree: unknown;
  };
  doc_meta?: { title: string };
  structure_quality?: { score: number; strategy_hint: string };
  reading_guide: string;
}

const structureOf = (e: Envelope) => (e.payload as OutlinePayload).structure;

const outline = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path, ...extra });

/** 单窗：条目成本启发式合计（§4.2-6 的计量口径） */
const windowCost = (entries: OutlineEntry[]): number =>
  entries.reduce((sum, e) => sum + estimateHeuristic(JSON.stringify(e)), 0);

/** 翻完整个呈现序列（B 组翻页契约的消费端），并留下首窗信息 */
async function collectOutline(client: Client, path: string) {
  const firstEnvelope = await outline(client, path);
  const session = firstEnvelope.session_id;
  let structure = structureOf(firstEnvelope);
  const firstWindow = outlineEntries(structure);
  const entries = [...firstWindow];
  let windows = 1;
  while (structure.truncated) {
    if (++windows > 400) throw new Error("大纲翻页未收敛");
    structure = structureOf(await outline(client, path, { session_id: session, outline_offset: structure.next_outline_offset! }));
    entries.push(...outlineEntries(structure));
  }
  return { firstEnvelope, session, windows, entries, firstWindow, firstTruncated: entries.length > firstWindow.length };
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

  // 低分深树文档：八组互不相干的词表按段轮换（相邻段零共享词汇 → 衔接度≈0 → 评分入稀疏档），
  // 同时保持三级标题树，供折叠行为做端到端验证（裁定 3）
  const topics = [
    ["猫", "柠檬", "扫地机", "枇杷", "电钻", "纸箱", "绿萝", "窗帘"],
    ["分片", "副本", "选举", "心跳", "快照", "日志", "索引", "行锁"],
    ["排班", "考勤", "报销", "发票", "差旅", "审批", "工位", "门禁"],
    ["播种", "灌溉", "施肥", "除草", "嫁接", "堆肥", "轮作", "间苗"],
    ["齿轮", "轴承", "凸轮", "液压", "焊接", "淬火", "公差", "装配"],
    ["和弦", "节拍", "泛音", "调式", "混响", "延音", "声场", "采样"],
    ["洋流", "季风", "冰川", "丹霞", "喀斯特", "板块", "震级", "洪积"],
    ["筹码", "盲注", "翻牌", "转牌", "底池", "诈唬", "范围", "赔率"],
  ];
  let topicCursor = 0;
  const rambling = (): string => {
    const chunks: string[] = [];
    for (let p = 0; p < 8; p++) {
      const words = topics[topicCursor++ % topics.length]!;
      const parts: string[] = [];
      for (let w = 0; w < 36; w++) parts.push(words[(topicCursor * 3 + w * 5) % words.length]!);
      chunks.push(`${parts.join("、")}。`);
    }
    return chunks.join("\n\n");
  };
  const deep: string[] = ["# 杂货笔记\n", rambling() + "\n"];
  for (const [i, name] of ["运维", "农事", "牌局"].entries()) {
    deep.push(`## ${name}篇\n\n${rambling()}\n`);
    for (let j = 1; j <= 2; j++) deep.push(`### ${name}篇${i}${j}\n\n${rambling()}\n`);
  }
  writeFileSync(DEEP_RAMBLING, deep.join("\n"), "utf8");

  // 裁定 12④ 的转义面：条目数过阈值走行式，脏标题（逗号/引号）必须往返无损
  const hostile: string[] = ["# 脏标题合集\n"];
  for (let i = 0; i < 24; i++) {
    const title = ['含,逗号', '含"双引号"', '含"引号"与,逗号混杂', `普通节${i}`][i % 4]!;
    hostile.push(`## ${title}\n\n第 ${i} 节的内容说明。\n`);
  }
  writeFileSync(HOSTILE_DOC, hostile.join("\n"), "utf8");

  const many: string[] = ["# 手册\n"];
  for (let i = 0; i < 80; i++) many.push(`## 节${i}\n\n第 ${i} 节的正文。\n`);
  writeFileSync(MANY_DOC, many.join("\n"), "utf8");

  // G 组（设计 §7.3）：曾经的越权读取面——非 Markdown、二进制伪装 .md、超限大小
  writeFileSync(`${TMP}tool.py`, "def leak():\n    return 'sk-should-never-be-read'\n", "utf8");
  writeFileSync(`${TMP}secret.env`, "API_KEY=sk-should-never-be-read\n", "utf8");
  writeFileSync(`${TMP}report.pdf`, "%PDF-1.4\n%\xE2\xE3\xCF\xD3\nstream\n", "binary");
  writeFileSync(OVERSIZE_DOC, `# 超限文档\n\n${"正文内容若干。".repeat(400)}\n`, "utf8");
  writeFileSync(`${TMP}bom.md`, `${BOM}# BOM 开头的标题

正文。
`, "utf8");

  // 设计 §5.2：60 个中等段落的纯散文（段落数即根级块数，用于比对分组后的 chunk 数量级）
  writeFileSync(
    PROSE_DOC,
    Array.from({ length: 60 }, (_, i) => paragraph(i * 5, 5)).join("\n\n"),
    "utf8",
  );

  // 设计 §5.2-2 的续读闭环：一个自身超预算的巨型段落（单行、无内部空行）独占一组
  writeFileSync(
    HUGE_PROSE_DOC,
    `小段开场。${paragraph(3, 3)}\n\n${paragraph(7, 250)}\n\n小段收尾。${paragraph(11, 3)}`,
    "utf8",
  );

  // 名片区原文超上限：300 条键值，每条含 30 个汉字，必然越过 frontmatterRawCharLimit
  const pad = Array.from({ length: 300 }, (_, i) => `note_${i}: ${"细节".repeat(15)}`).join("\n");
  writeFileSync(HUGE_FM_DOC, `---\ntitle: 巨型名片\n${pad}\n---\n\n# 首节\n\n正文。\n`, "utf8");

  // 大目录骨架化（2026-09-22 裁定）：30 章 × 3 层 = 90 节，条目数越过 outlineSkeletonEntryThreshold
  let skSeed = 0;
  const skeleton: string[] = [];
  for (let i = 1; i <= 30; i++) {
    skeleton.push(`# 第${i}章 主题\n\n${paragraph((skSeed += 6), 8)}\n`);
    skeleton.push(`## ${i}.1 节\n\n${paragraph((skSeed += 6), 8)}\n`);
    skeleton.push(`### ${i}.1.1 细目\n\n${paragraph((skSeed += 6), 8)}\n`);
  }
  writeFileSync(SKELETON_DOC, skeleton.join("\n"), "utf8");
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("AC-1 结构文档全流程", () => {
  it("首次 outline 返回预算内首窗 + structure_quality，首窗远小于全文", async () => {
    const { client } = await setup();
    const envelope = await outline(client, BIG_DOC);
    expect(envelope.mode).toBe("structured");
    const payload = envelope.payload as OutlinePayload;
    expect(payload.structure.total_sections).toBeGreaterThan(20);
    expect(payload.structure.max_depth).toBe(3);
    expect(payload.structure_quality!.score).toBeGreaterThanOrEqual(0.6);
    // 信封的 token_estimate 走启发式（§3.2-3），故"响应远小于全文"两侧同计量口径、离线精确编码
    const exactResponse = estimateTokens(JSON.stringify(payload.structure));
    expect(exactResponse).toBeLessThan(payload.file_meta.total_tokens_estimate * 0.1);
    expect(envelope.token_estimate).toBeGreaterThan(0);
    expect(["tiktoken", "heuristic"]).toContain(payload.file_meta.token_estimate_method);
  });

  it("section depth=0 内容边界对齐标题层级（AC-1 第 2 项）", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    const chapter = entries.find((n) => n.section_id === "s-数据管道")!;
    const rs = await section(client, chapter.section_id, { session_id: session });
    const content = (rs.payload as { content: string }).content;
    expect(content).toContain("# 数据管道");
    expect(content).not.toContain("## 采集\n"); // 子节内容不进入 depth=0
    expect(rs.mode).toBe("structured");
  });

  it("depth=1 含一级子节直接内容、不含二级内容；子节 token_estimate 与实际内容一致（叶节点）", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    const rs = await section(client, "s-数据管道", { depth: 1, session_id: session });
    const p = rs.payload as { content: string; children: Array<{ section_id: string; omitted: boolean }>; content_tokens: number };
    expect(p.content).toContain("## 采集\n");
    // depth=1 包含一级子节（采集/加工）的直接内容，但不包含二级（方案N）的内容
    expect(p.content).not.toContain("### 采集方案1\n\n");
    expect(p.children.every((c) => !c.omitted)).toBe(true);

    // 叶节点：大纲 token_estimate 与实读 content_tokens 完全一致（误差 < 15% 的特例=相等）
    const leaf = entries.find((n) => n.section_id === "s-数据管道--采集--采集方案1")!;
    const rsLeaf = await section(client, leaf.section_id, { session_id: session });
    expect((rsLeaf.payload as { content_tokens: number }).content_tokens).toBe(leaf.token_estimate);
  });

  it("大纲子树估算与 depth 实读内容误差 <15%（AC-1 第 3 项，自底向上求和的精度守卫）", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    // 选一个"子节点全为叶子"的节：depth=1 即覆盖其整棵子树，实读量可与子树估算直接对账
    const node = entries.find((n) => n.section_id === "s-数据管道--采集")!;
    const childIds = entries.filter((n) => n.section_id.startsWith("s-数据管道--采集--"));
    expect(childIds.length).toBe(node.children_count);
    const rs = await section(client, node.section_id, { depth: 1, session_id: session });
    const read = (rs.payload as { content_tokens: number }).content_tokens;
    expect(Math.abs(read - node.token_estimate) / node.token_estimate).toBeLessThan(0.15);
  });

  it("巨型节 >3000 token → 截断到段落边界，content_offset 循环续读拼接与原文全等（AC-1 第 4 项）", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    const giant = entries.find((n) => n.section_id === "s-平台总览--巨型附录")!;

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
    const a = await collectOutline(client, BIG_DOC);
    const b = await collectOutline(client, BIG_DOC);
    expect(b.entries.map((n) => n.section_id).sort()).toEqual(a.entries.map((n) => n.section_id).sort());
    // 跨会话也必须一致：id 由内容决定，与会话无关
    const c = await collectOutline(client, BIG_DOC);
    expect(c.entries.map((n) => n.section_id)).toEqual(a.entries.map((n) => n.section_id));
  });
});

describe("AC-1 附：大纲预算与翻页（M2.5 B 组，裁定 7/11）", () => {
  it("首窗成本 ≤ overviewTokenBudget，超预算时 truncated + next_outline_offset 且可续读", async () => {
    const { client } = await setup();
    const { firstWindow, firstTruncated, entries } = await collectOutline(client, MANY_DOC);
    expect(entries.length).toBeGreaterThan(firstWindow.length); // 本文档必须真的需要翻页
    expect(firstTruncated).toBe(true);
    expect(windowCost(firstWindow)).toBeLessThanOrEqual(CONFIG.overviewTokenBudget);
  });

  it("各窗拼接 = 完整呈现序列（不重、不漏、不错序）", async () => {
    const { client } = await setup();
    const { session, entries, windows } = await collectOutline(client, MANY_DOC);
    const structure = structureOf(await outline(client, MANY_DOC, { session_id: session }));
    expect(structure.total_sections).toBe(entries.length);
    expect(windows).toBeGreaterThan(1);
    // 序位连续：第 i 条的序位就是 i，翻页偏移即此序位
    const ids = entries.map((e) => e.section_id);
    expect(new Set(ids).size).toBe(ids.length);
    const second = structureOf(await outline(client, MANY_DOC, { session_id: session, outline_offset: 1 }));
    expect(outlineEntries(second)[0]!.section_id).toBe(ids[1]);
  });

  it("大纲瘦身后，2 万 token 级文档一窗装得下（C 组经济化的直接效果）", async () => {
    const { client } = await setup();
    const { entries, windows } = await collectOutline(client, BIG_DOC);
    expect(windows).toBe(1);
    const structure = structureOf(await outline(client, BIG_DOC));
    expect(structure.truncated).toBe(false);
    expect(structure.next_outline_offset).toBeNull();
    expect(entries).toHaveLength(structure.total_sections);
  });

  it("高分文档不折叠：呈现序列即完整大纲（条目数与节数一致）", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    const st = structureOf(await outline(client, BIG_DOC, { session_id: session }));
    expect(st.presentation.form).not.toBe("flattened");
    expect(st.presentation.folded_below_level).toBeNull();
    expect(entries).toHaveLength(st.total_sections);
  });

  it("outline_offset 超出序列长度 → 空窗 + notice，不报错、不丢已交付部分", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, BIG_DOC);
    const beyond = await outline(client, BIG_DOC, { session_id: session, outline_offset: entries.length + 5 });
    const st = structureOf(beyond);
    expect(outlineEntries(st)).toHaveLength(0);
    expect(st.truncated).toBe(false);
    expect(st.next_outline_offset).toBeNull();
    expect(beyond.notices?.join()).toContain("超出呈现序列长度");
  });

  it("低分文档默认折叠：只呈现前 N 层、节点保留 section_id + children_count，depth=1 可展开", async () => {
    const { client } = await setup();
    const opened = await outline(client, DEEP_RAMBLING);
    const st = structureOf(opened);
    const payload = opened.payload as OutlinePayload;
    expect(payload.structure_quality!.score).toBeLessThan(CONFIG.strategyHintThresholds[0]);
    expect(st.presentation.form).toBe("flattened");
    expect(st.presentation.folded_below_level).toBe(CONFIG.outlineFoldKeepLevels);
    expect(st.total_sections).toBeGreaterThan(outlineEntries(st).length); // 确实有内容被折叠掉
    expect(outlineEntries(st).some((e) => e.level >= 3)).toBe(false); // 三级及更深不进序列
    // 折叠不移除访问路径：带 children_count 的节点可直接下钻展开
    const parent = outlineEntries(st).find((e) => e.children_count > 0)!;
    const expanded = await section(client, parent.section_id, { depth: 1, session_id: opened.session_id });
    const children = (expanded.payload as { children: Array<{ section_id: string }> }).children;
    expect(children.length).toBe(parent.children_count);
  });
});

describe("C 组：行式编码与 schema 经济化（裁定 12）", () => {
  it("行式负载自带表头，列序即 schema", async () => {
    const { client } = await setup();
    const st = structureOf(await outline(client, BIG_DOC));
    expect(st.presentation.encoding).toBe("rows");
    expect(parseCsv(st.tree as string)[0]).toEqual([
      "section_id", "title", "level", "children_count", "line_start", "line_end", "tokens", "preview",
    ]);
  });

  it("脏标题（逗号/引号混杂）经行式编码往返无损，且仍可据 section_id 直接下钻", async () => {
    const { client } = await setup();
    const { session, entries } = await collectOutline(client, HOSTILE_DOC);
    expect(entries.length).toBeGreaterThanOrEqual(CONFIG.rowTableMinRows); // 必须真的走了行式
    const dirty = entries.filter((e) => e.title.includes(",") || e.title.includes('"'));
    expect(dirty.length).toBeGreaterThan(0);
    for (const entry of dirty) {
      // title 前缀的井号级仍带 D1 已知偏差（多一个 #），故比对文本部分——D 组修好后此断言仍成立
      const titleText = entry.title.replace(/^#+\s*/, "");
      const rs = await section(client, entry.section_id, { session_id: session });
      expect((rs.payload as { content: string }).content).toContain(titleText);
    }
    // 转义没把行列打乱：条目数与节数一致，每条都带合法 id
    expect(entries).toHaveLength(structureOf(await outline(client, HOSTILE_DOC, { session_id: session })).total_sections);
    expect(entries.every((e) => /^s-/.test(e.section_id) && Number.isFinite(e.line_range[0]))).toBe(true);
  });

  it("内部节点不给 preview、叶子给（preview 自适应，砍掉无导航价值的重复内容）", async () => {
    const { client } = await setup();
    const { entries } = await collectOutline(client, BIG_DOC);
    const internal = entries.filter((e) => e.children_count > 0);
    const leaves = entries.filter((e) => e.children_count === 0);
    expect(internal.length).toBeGreaterThan(0);
    expect(internal.every((e) => e.summary_preview === "")).toBe(true);
    expect(leaves.every((e) => e.summary_preview.length > 0)).toBe(true);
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
    const before = await collectOutline(client, BIG_DOC);
    const idsBefore = before.entries.map((n) => n.section_id);
    // 末尾追加（mtime 变化）
    writeFileSync(BIG_DOC, readFileSync(BIG_DOC, "utf8") + "\n# 追加章节\n\n新增内容。\n", "utf8");
    const second = await outline(client, BIG_DOC, { session_id: before.session });
    expect(second.notices?.join()).toContain("重新解析");
    const after = await collectOutline(client, BIG_DOC);
    expect(after.entries.map((n) => n.section_id)).toEqual([...idsBefore, "s-追加章节"]);
    // 旧版本条目不留存：status 对同一路径只回一条（F2）
    const st = await status(client, { session_id: before.session });
    const docs = (st.payload as { documents: Array<{ path: string }> }).documents;
    expect(docs).toHaveLength(1);
    expect(docs[0]!.path).toBe(resolve(BIG_DOC));
    // 焦点指向新版本：不带 path 的 section 仍可用
    const rs = await section(client, "s-追加章节", { session_id: before.session });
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

  it("F1：传入未知/过期 session_id → notices 明说状态已丢，绝不静默换新", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const gone = `sess-${"0".repeat(12)}`;
    const reopened = await outline(client, BIG_DOC, { session_id: gone });
    expect(reopened.session_id).not.toBe(gone);
    expect(reopened.notices?.join()).toContain(gone);
    expect(reopened.notices?.join()).toContain("此前阅读状态未保留");
    // 活着的有效 id 不该报（否则每次调用都是噪声）
    const alive = await outline(client, BIG_DOC, { session_id: opened.session_id });
    expect(alive.notices ?? []).toEqual([]);
    // status 与 section 同样要报（三处入口同一 helper）
    const rs = await section(client, "s-数据管道", { session_id: gone });
    expect(rs.notices?.join()).toContain("此前阅读状态未保留");
    const st = await status(client, { session_id: gone });
    expect(st.notices?.join()).toContain("已新建会话");
  });

  it("F3：status.cache_stats 四计数自洽（同版本重复装载只算命中、不算重建）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const session = opened.session_id;
    await outline(client, BIG_DOC, { session_id: session });
    await section(client, "s-数据管道", { session_id: session });
    const stats = (await status(client, { session_id: session })).payload as {
      cache_stats: { hits: number; misses: number; rebuilds: number; evictions: number };
    };
    expect(Object.keys(stats.cache_stats).sort()).toEqual(["evictions", "hits", "misses", "rebuilds"]);
    expect(stats.cache_stats.misses).toBe(1); // 只有首次真解析
    expect(stats.cache_stats.hits).toBe(2);
    expect(stats.cache_stats.rebuilds).toBe(0);
    expect(stats.cache_stats.evictions).toBe(0);
  });

  it("F6（裁定 2）：解析产物跨会话共享——第二个会话不重新解析，轨迹各算各的", async () => {
    const { client } = await setup();
    const a = await outline(client, BIG_DOC);
    await section(client, "s-数据管道", { session_id: a.session_id });
    const b = await outline(client, BIG_DOC); // 不带 session_id ⇒ 新会话
    expect(b.session_id).not.toBe(a.session_id);

    const statsOf = async (sessionId: string) =>
      ((await status(client, { session_id: sessionId })).payload as { cache_stats: { hits: number; misses: number } }).cache_stats;
    expect((await statsOf(b.session_id)).misses).toBe(1); // 全进程只解析过一次
    expect((await statsOf(b.session_id)).hits).toBeGreaterThanOrEqual(1); // 第二个会话直接复用产物
    // 会话只保留轨迹：新会话的已读清单不含旧会话读过的节
    const docB = ((await status(client, { session_id: b.session_id })).payload as {
      documents: Array<{ read_history: string[] }>;
    }).documents[0]!;
    expect(docB.read_history).toEqual([]);
  });
});

describe("AC-3 降级路径（M2 已覆盖部分）", () => {
  it("无标题散文 → degraded_summary，chunk 可读，mode_reason 非空，doc_meta 保住主题线索", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}no-heading-prose.md`);
    expect(opened.mode).toBe("degraded_summary");
    expect(opened.mode_reason).toContain("段落分组");
    expect((opened.payload as OutlinePayload).doc_meta!.title).toBeTruthy();
    // 降级列表同样是 flattened，走同一套 outline_offset 翻页（§5.2-5）
    expect(structureOf(opened).presentation.form).toBe("flattened");
    const chunk = await section(client, "chunk-1", { session_id: opened.session_id });
    expect((chunk.payload as { content: string }).content.length).toBeGreaterThan(0);
  });

  it("长散文按预算累加成组：chunk 数量级下降、单 chunk 一跳读完（§5.2）", async () => {
    const { client } = await setup();
    const source = readFileSync(PROSE_DOC, "utf8");
    const paraCount = source.split("\n\n").length;
    const { entries, session } = await collectOutline(client, PROSE_DOC);

    expect(entries.length).toBeLessThan(paraCount / 3); // 旧实现是一段一 chunk，累加封组后必须降量级
    // 组区间按文档序、互不重叠、首尾闭合（块内不切的端到端面）
    expect(entries[0]!.line_range[0]).toBe(1);
    expect(entries[entries.length - 1]!.line_range[1]).toBe(source.split("\n").length);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i - 1]!.line_range[1]).toBeLessThan(entries[i]!.line_range[0]);
    }
    // 组预算刻意小于读预算：正常组一次即读完，只有超大块才需要续读
    expect(entries.every((e) => e.token_estimate <= CONFIG.sectionTokenBudget)).toBe(true);
    const first = await section(client, entries[0]!.section_id, { session_id: session });
    expect((first.payload as { truncated: boolean }).truncated).toBe(false);
    expect((first.payload as { content: string }).content.length).toBeGreaterThan(0);
  });

  it("降级：单个超预算块独占一组，靠 content_offset 续读闭环读完（§5.2-2）", async () => {
    const { client } = await setup();
    const source = readFileSync(HUGE_PROSE_DOC, "utf8");
    const { entries, session } = await collectOutline(client, HUGE_PROSE_DOC);
    const huge = entries.find((e) => e.token_estimate > CONFIG.sectionTokenBudget);
    expect(huge).toBeDefined();
    // 独占：整组行区间就是那一个块（前后小段不与之同组）
    expect(huge!.line_range).toEqual([3, source.split("\n").length - 2]);

    let offset: number | undefined = undefined;
    let assembled = "";
    let hops = 0;
    for (;;) {
      const rs = await section(client, huge!.section_id, {
        session_id: session,
        ...(offset !== undefined ? { content_offset: offset } : {}),
      });
      const p = rs.payload as { content: string; truncated: boolean; next_content_offset: number | null };
      assembled += p.content;
      hops++;
      if (!p.truncated) break;
      offset = p.next_content_offset!;
      if (hops > 60) throw new Error("续读未收敛");
    }
    const expected = source.split("\n").slice(huge!.line_range[0] - 1, huge!.line_range[1]).join("\n");
    expect(hops).toBeGreaterThan(1); // 真的需要多跳，否则这条用例没验到续读
    expect(assembled).toBe(expected);
  });

  it("空文件 → Level 2 plain_text 响应，不抛异常", async () => {
    const { client } = await setup();
    const envelope = await outline(client, `${FIXTURES}empty.md`);
    expect(envelope.mode).toBe("plain_text");
    expect(envelope.mode_reason).toBeTruthy();
    expect((envelope.payload as OutlinePayload).doc_meta!.title).toBeTruthy();
  });

  it("section 未知 section_id → in-band plain_text 信封，不抛异常", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}structured-3-levels.md`);
    const rs = await section(client, "s-不存在的章节", { session_id: opened.session_id });
    expect(rs.mode).toBe("plain_text");
    expect(rs.mode_reason).toContain("不存在");
  });
});

describe("§6 结构保真端到端（D 组）", () => {
  const TITLE_DOC = `${FIXTURES}title-fidelity.md`;

  it("文档头不产章节、不进 id，名片与大纲分家（裁定 19）", async () => {
    const { client } = await setup();
    const { firstEnvelope, entries } = await collectOutline(client, TITLE_DOC);
    const payload = firstEnvelope.payload as OutlinePayload;
    expect(payload.frontmatter?.fields).toEqual({
      title: "部署手册",
      date: "2026-09-14",
      tags: "[ops, mcp]",
      draft: "false",
    });
    // 名片不再住在文件物理事实里
    expect("frontmatter" in payload.file_meta).toBe(false);
    expect("frontmatter_raw" in payload.file_meta).toBe(false);
    expect(entries.some((e) => e.title.includes("部署手册"))).toBe(false);
    // 4 个真标题：第一章 / 含标记的二级 / setext 一级 / emoji 三级
    expect(entries.map((e) => e.title)).toEqual([
      "# 第一章 架构总览",
      "## 含**粗体**与`行内代码`的标题 ##",
      "Setext 一级标题",
      "### 表情🚀标题",
    ]);
  });

  it("line_range 与源文件真实行号对齐（文档头占的行不算正文）", async () => {
    const { client } = await setup();
    const lines = readFileSync(TITLE_DOC, "utf8").split("\n");
    const { entries } = await collectOutline(client, TITLE_DOC);
    for (const entry of entries) {
      expect(lines[entry.line_range[0] - 1]).toBe(entry.title);
    }
  });

  it("section_path 继承保真：闭合井号与行内标记原样出现在末段", async () => {
    const { client } = await setup();
    const opened = await outline(client, TITLE_DOC);
    const rs = await section(client, "s-第一章-架构总览--含粗体与行内代码的标题", { session_id: opened.session_id });
    const p = rs.payload as { section_path: string; content: string };
    expect(p.section_path).toBe("第一章 架构总览 > 含**粗体**与`行内代码`的标题 ##");
    expect(p.content).toContain("这段是代码块之后的第一个段落");
  });

  it("名片原文整段给出（裁定 14）+ 完整时丢失量为 0（裁定 19）", async () => {
    const { client } = await setup();
    const { firstEnvelope } = await collectOutline(client, TITLE_DOC);
    const fm = firstEnvelope.payload as OutlinePayload;
    // 逐字原文，不含两侧分隔线；owner 是嵌套结构，键值挑不出，但原文带得回
    expect(fm.frontmatter?.raw).toBe("title: 部署手册\ndate: 2026-09-14\ntags: [ops, mcp]\ndraft: false\nowner:\n  name: 张三");
    expect(fm.frontmatter?.fields.owner).toBeUndefined();
    expect(fm.frontmatter?.raw_omitted_chars).toBe(0);
  });

  it("名片原文超字符上限：报出被切掉的字符数，不留布尔位（裁定 19）", async () => {
    const { client } = await setup();
    const opened = await outline(client, HUGE_FM_DOC);
    const fm = (opened.payload as OutlinePayload).frontmatter!;
    const raw = fm.raw!;
    expect(raw.length).toBeLessThanOrEqual(CONFIG.frontmatterRawCharLimit);
    // 丢失量就是丢失量：给回多少 + 欠多少 = 原文全长（布尔位做不到这件事）
    const full = readFileSync(HUGE_FM_DOC, "utf8").split("---")[1]!.trim();
    expect(raw.length + fm.raw_omitted_chars).toBe(full.length);
    expect(fm.raw_omitted_chars).toBeGreaterThan(0);
    // 断口不落在半条键值上：末条必须是完整一行，且不以换行结尾
    expect(raw.endsWith("\n")).toBe(false);
    expect(raw.split("\n").pop()).toMatch(/^note_\d+: (?:细节){15}$/);
    // 开头不丢：第一行仍是 title，Agent 不会因为截断丢掉主题线索
    expect(raw.startsWith("title: 巨型名片\n")).toBe(true);
    expect(fm.fields.title).toBe("巨型名片");
  });

  it("无名片区的文档：整个 frontmatter 字段缺席（不是空壳）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const payload = opened.payload as OutlinePayload;
    expect("frontmatter" in payload).toBe(false);
    expect("frontmatter" in payload.file_meta).toBe(false);
  });

  it("降级文档的名字用文件名，不拿内部段落组标签冒充（裁定 19）", async () => {
    const { client } = await setup();
    const opened = await outline(client, PROSE_DOC);
    const payload = opened.payload as OutlinePayload;
    expect(payload.doc_meta?.title).toBe("prose-long.md");
    expect(payload.doc_meta?.title).not.toContain("段落组");
    // 失败信封的文档清单同源于此，一并钉住
    const missed = await section(client, "s-不存在-的节", { session_id: opened.session_id });
    const listed = missed.payload as { documents: Array<{ path: string; title: string }> };
    expect(listed.documents[0]?.title).toBe("prose-long.md");
  });
});

describe("§4.2 大目录先给骨架（2026-09-22 裁定）", () => {
  it("90 节的三层目录：首窗全是前两层，且折叠是规模触发而非评分触发", async () => {
    const { client } = await setup();
    const opened = await outline(client, SKELETON_DOC);
    const p = opened.payload as OutlinePayload;
    expect(p.structure.total_sections).toBe(90); // 折叠不改口全文结构
    expect(p.structure.max_depth).toBe(3);
    expect(p.structure_quality!.score).toBeGreaterThanOrEqual(CONFIG.strategyHintThresholds[0]); // 评分够好，折叠只能来自规模
    expect(p.structure.presentation).toMatchObject({ form: "flattened", folded_below_level: CONFIG.outlineFoldKeepLevels });
    const first = outlineEntries(p.structure);
    expect(first.every((e) => e.level <= CONFIG.outlineFoldKeepLevels)).toBe(true);
    expect(first.length).toBeGreaterThan(13); // 骨架视角比细目视角装得多（旧行为首窗 13 条）
  });

  it("折叠不撤走访问路径：提示语给出 depth=1，展开后第三层真能读到", async () => {
    const { client } = await setup();
    const opened = await outline(client, SKELETON_DOC);
    expect((opened.next_actions_hint ?? []).some((h) => h.includes("depth=1"))).toBe(true);
    const parent = outlineEntries((opened.payload as OutlinePayload).structure).find(
      (e) => e.level === CONFIG.outlineFoldKeepLevels && e.children_count > 0,
    )!;
    const rs = await section(client, parent.section_id, { depth: 1, session_id: opened.session_id });
    const p = rs.payload as { content: string; children: Array<{ level: number; title: string }> };
    expect(p.children.length).toBeGreaterThan(0);
    expect(p.content).toContain("### ");
  });
});

describe("§3.1.5 跨工具文档解析三规则（裁定 10）", () => {
  it("规则 1：同名标题路径在两份文档里各自解析，互不串台", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const b = await outline(client, DUP_B);
    const idA = outlineEntries(structureOf(a))[0]!.section_id;
    const idB = outlineEntries(structureOf(b))[0]!.section_id;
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
    const id = outlineEntries(structureOf(a))[0]!.section_id;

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

describe("§7.3 G 组安全边界（M2 之前任意文件皆可读）", () => {
  it("G1：非 Markdown、二进制伪装 .md 全部 Level 2 拒绝且不抛异常，内容不外泄", async () => {
    const { client } = await setup();
    for (const p of [`${TMP}tool.py`, `${TMP}secret.env`, `${TMP}report.pdf`, `${FIXTURES}binary-as-md.md`]) {
      const e = await outline(client, p);
      expect(e.mode).toBe("plain_text");
      expect(e.mode_reason).toBeTruthy();
      expect(e.payload).toBeNull();
      expect(JSON.stringify(e)).not.toContain("sk-should-never-be-read"); // 密钥原文一个字节都不出去
    }
  });

  it("G2：超过大小上限即拒（原因含实际上限），调高上限后同一文件可读", async () => {
    const strict = await setup(new SessionManager({ configPath: writeConfig("cap-1k", JSON.stringify({ maxFileSizeBytes: 1024 })) }));
    const denied = await outline(strict.client, OVERSIZE_DOC);
    expect(denied.mode).toBe("plain_text");
    expect(denied.mode_reason).toContain("超过上限 1024 字节");
    const loose = await setup(new SessionManager({ configPath: writeConfig("cap-big", JSON.stringify({ maxFileSizeBytes: 10_000_000 })) }));
    expect((await outline(loose.client, OVERSIZE_DOC)).mode).toBe("structured");
  });

  it("G3：白名单生效后目录外一律业务失败；没有配置文件时全放行", async () => {
    const inside = `${TMP}bom.md`;
    const outside = `${FIXTURES}structured-3-levels.md`;
    const w = await setup(new SessionManager({ configPath: writeConfig("allow-tmp", JSON.stringify({ allowedDirs: [TMP] })) }));
    expect((await outline(w.client, inside)).mode).toBe("structured");
    const denied = await outline(w.client, outside);
    expect(denied.mode).toBe("plain_text");
    expect(denied.mode_reason).toContain("越出白名单");
    expect(denied.mode_reason).toContain(outside); // G4 裁定：本地进程不脱敏路径，绝对路径是有用的排障信息
    const open = await setup(); // 默认无配置文件
    expect((await outline(open.client, outside)).mode).toBe("structured");
  });

  it("G3 失效方向：配置文件损坏 ⇒ 安全项 fail-closed，连正常文档也拒读", async () => {
    const broken = writeConfig("broken", `{ "allowedDirs": [`);
    const { client } = await setup(new SessionManager({ configPath: broken }));
    const e = await outline(client, BIG_DOC);
    expect(e.mode).toBe("plain_text");
    expect(e.mode_reason).toContain("fail-closed");
    expect(e.mode_reason).toContain(broken);
  });

  it("BOM 不污染标题保真与行号（D 组保真的连带面）", async () => {
    const { client } = await setup();
    const e = await outline(client, `${TMP}bom.md`);
    const entries = outlineEntries(structureOf(e));
    expect(entries[0]!.title).toBe("# BOM 开头的标题");
    expect(entries[0]!.line_range[0]).toBe(1);
  });
});
