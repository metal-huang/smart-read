/**
 * M2 集成测试（PRD AC-1 / AC-2 / AC-3 主项）：真实 outline/section/search 走完整 MCP 链路。
 * M2.5 第 0 步按裁定 9 走四语义工具；大纲窗口自裁定 22 起受「整次响应 40 KB / 目录 2000 行」双闸封顶，
 * 游标就是源文件行号（翻页契约见 AC-1）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries, outlineWire } from "../../tools/csv.js";
import { forwardSlash, expectDisplayPath } from "../helpers/paths.js";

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
/** frontmatter 信息区原文超字符上限的文档（2026-09-22 裁定"原文整段也给"的截断护栏载体） */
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

async function setup(manager?: Runtime) {
  // 默认给一个不存在的配置文件路径：用例绝不能受开发者本人的 ~/.smartread/config.json 影响
  const server = createSmartReadServer(manager ?? new Runtime({ configPath: join(TMP, "absent-config.json") }));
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

/**
 * 下钻入口 = 目录那一行（裁定 24）+ path 必填（2026-09-28 裁定 28）：`loc` 给大纲条目或直接给行号；
 * `doc_version` 只是可选对账字段。按标题定位请在调用方先用 `byTitle(entries, …)` 取到条目——
 * 测试手里的线索不该比 Agent 多。
 */
const section = (client: Client, path: string, loc: OutlineEntry | number, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_section", {
    path,
    section_line: typeof loc === "number" ? loc : loc.line_range[0],
    ...extra,
  });
const search = (client: Client, path: string, query: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_search", { path, query, ...extra });

interface OutlinePayload {
  file_meta: {
    path: string;
    size_bytes: number;
  };
  /** 裁定 19：frontmatter 信息区与大纲在响应体里分家，与 file_meta/structure 平级 */
  frontmatter?: {
    fields: Record<string, string>;
    raw?: string;
    raw_omitted_chars: number;
  };
  structure: {
    total_sections: number;
    max_depth: number;
    truncated: boolean;
    /** 裁定 22⑤：续读游标就是源文件行号（1 基），与下钻入口同一坐标系 */
    next_outline_from_line: number | null;
    /** 裁定 22③：还差多少条没给——"怕丢尾巴"用数字解决，不砍中间 */
    remaining_entries: number;
    presentation: { form: "tree" | "compact" | "flattened"; folded_below_level: number | null; encoding: string };
    /** 裁定 20：大纲载体是 Markdown 目录行文本（一行一条，尾注 {起-止 子节数 规模}） */
    outline: string;
  };
  doc_meta?: { title: string };
  structure_quality?: { score: number; strategy_hint: string };
  reading_guide: string;
}

const structureOf = (e: Envelope) => (e.payload as OutlinePayload).structure;

const outline = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path, ...extra });

/** 翻完整个呈现序列（B 组翻页契约的消费端），并留下首窗信息与版本戳（裁定 30：续读必带戳） */
async function collectOutline(client: Client, path: string) {
  const firstEnvelope = await outline(client, path);
  const stamp = firstEnvelope.doc_version!;
  let structure = structureOf(firstEnvelope);
  const firstWindow = outlineEntries(structure);
  const firstWire = outlineWire(structure);
  const entries = [...firstWindow];
  let windows = 1;
  while (structure.truncated) {
    if (++windows > 400) throw new Error("大纲翻页未收敛");
    structure = structureOf(
      await outline(client, path, {
        outline_from_line: structure.next_outline_from_line!,
        doc_version: stamp,
      }),
    );
    entries.push(...outlineEntries(structure));
  }
  return {
    firstEnvelope,
    /** 主闸量的是整次响应的字节（裁定 22），不是大纲那块文本 */
    firstBytes: Buffer.byteLength(JSON.stringify(firstEnvelope), "utf8"),
    /** 下钻定位凭据的另一半：行号配 path 才定位到那份文档（裁定 28）；文档号只是可选对账字段 */
    docVersion: firstEnvelope.doc_version!,
    windows,
    entries,
    firstWindow,
    firstWire,
    firstTruncated: entries.length > firstWindow.length,
  };
}

/** 按标题片段定位一节——测试手里能有的东西，与 Agent 手里的一样多：只有目录文本 */
const byTitle = (entries: readonly OutlineEntry[], needle: string): OutlineEntry => {
  const hit = entries.find((e) => e.title.includes(needle));
  if (!hit) throw new Error(`目录里没有含「${needle}」的标题行`);
  return hit;
};

// 伪随机词表拼句：每句内容随 seed 变化，避免 BPE 对重复文本高度压缩导致 token 数虚低
const WORDS = [
  "platform",
  "pipeline",
  "throughput",
  "latency",
  "partition",
  "replica",
  "consensus",
  "gateway",
  "schema",
  "buffer",
  "throttle",
  "backfill",
  "checkpoint",
  "quorum",
  "segment",
  "compaction",
  "shard",
  "routing",
  "overflow",
  "drain",
  "ingest",
  "enrich",
  "archive",
  "replay",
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
  // 三章 × 每章 2 节 × 每节 3 小节 + 一个巨型节（远超 6000 字节触发截断），总量约 6 万字节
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

  // §3.1.5 规则 1：两份文档含完全相同的标题路径 → 内部 section_id 字面量相同，唯一性是 (文档, id) 二元组
  // （该 id 自 2026-11-27 起不再出现在 response body 里，此处只讲内部索引口径）
  for (const [file, mark] of [
    ["dup-a.md", "甲"],
    ["dup-b.md", "乙"],
  ] as const) {
    writeFileSync(`${TMP}${file}`, `# 共享标题\n\n${mark}的引言内容。\n\n## 同名小节\n\n${mark}的子节内容。\n`, "utf8");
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

  // 脏标题面：换 Markdown 载体后（裁定 20）逗号与引号不再有分隔语义，逐字往返是新的契约
  const hostile: string[] = ["# 脏标题合集\n"];
  for (let i = 0; i < 24; i++) {
    const title = ["含,逗号", '含"双引号"', '含"引号"与,逗号混杂', `普通节${i}`][i % 4]!;
    hostile.push(`## ${title}\n\n第 ${i} 节的内容说明。\n`);
  }
  writeFileSync(HOSTILE_DOC, hostile.join("\n"), "utf8");

  // 翻页用例的载体：便宜载体 + 40 KB 主闸之下，条目数要够多才会撞闸（裁定 22 的三门槛叠加顺序是
  // 先折叠成骨架、再套双闸，而这份两层目录折不动，只能靠条目数把窗口撑爆）
  const many: string[] = ["# 手册\n"];
  for (let i = 0; i < 2500; i++) many.push(`## 节${i}\n\n第 ${i} 节的正文。\n`);
  writeFileSync(MANY_DOC, many.join("\n"), "utf8");

  // G 组（设计 §7.3）：曾经的越权读取面——非 Markdown、二进制伪装 .md、超限大小
  writeFileSync(`${TMP}tool.py`, "def leak():\n    return 'sk-should-never-be-read'\n", "utf8");
  writeFileSync(`${TMP}secret.env`, "API_KEY=sk-should-never-be-read\n", "utf8");
  writeFileSync(`${TMP}report.pdf`, "%PDF-1.4\n%\xE2\xE3\xCF\xD3\nstream\n", "binary");
  writeFileSync(OVERSIZE_DOC, `# 超限文档\n\n${"正文内容若干。".repeat(400)}\n`, "utf8");
  writeFileSync(
    `${TMP}bom.md`,
    `${BOM}# BOM 开头的标题

正文。
`,
    "utf8",
  );

  // 设计 §5.2：60 个中等段落的纯散文（段落数即根级块数，用于比对分组后的 chunk 数量级）
  writeFileSync(PROSE_DOC, Array.from({ length: 60 }, (_, i) => paragraph(i * 5, 5)).join("\n\n"), "utf8");

  // 设计 §5.2-2 的续读闭环：一个自身超预算的巨型段落（单行、无内部空行）独占一组
  writeFileSync(
    HUGE_PROSE_DOC,
    `小段开场。${paragraph(3, 3)}\n\n${paragraph(7, 250)}\n\n小段收尾。${paragraph(11, 3)}`,
    "utf8",
  );

  // frontmatter 信息区原文超上限：300 条键值，每条含 30 个汉字，必然越过 frontmatterRawCharLimit
  const pad = Array.from({ length: 300 }, (_, i) => `note_${i}: ${"细节".repeat(15)}`).join("\n");
  writeFileSync(HUGE_FM_DOC, `---\ntitle: 巨型frontmatter 信息区\n${pad}\n---\n\n# 首节\n\n正文。\n`, "utf8");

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
  it("首次 outline 返回预算内首窗；structure_quality 实验特性默认关（2026-10-16），字段整体缺席", async () => {
    const { client } = await setup();
    const envelope = await outline(client, BIG_DOC);
    expect(envelope.structure_level).toBe("full");
    const payload = envelope.payload as OutlinePayload;
    expect(payload.structure.total_sections).toBeGreaterThan(20);
    expect(payload.structure.max_depth).toBe(3);
    expect("structure_quality" in payload).toBe(false); // 默认关：不算、不回带
    // E1 起全仓一把字节尺：结构部分远小于全文，两侧同尺子
    const responseCost = Buffer.byteLength(JSON.stringify(payload.structure), "utf8");
    expect(responseCost).toBeLessThan(payload.file_meta.size_bytes * 0.1);
    expect(envelope.payload_bytes).toBeGreaterThan(0);
  });

  it("配置文件显式开启 structureQuality ⇒ structure_quality 回带评分与 hint（实验特性开态）", async () => {
    const cfg = writeConfig("sq-on", JSON.stringify({ structureQuality: { enabled: true } }));
    const { client } = await setup(new Runtime({ configPath: cfg }));
    const payload = (await outline(client, BIG_DOC)).payload as OutlinePayload;
    expect(payload.structure_quality).toBeDefined();
    expect(payload.structure_quality!.score).toBeGreaterThanOrEqual(0.55); // E1 中文锚定语料标定后的既有基线（见 git blame）
    expect(payload.structure_quality!.strategy_hint).toBeTruthy();
  });

  it("section depth=0 内容边界对齐标题层级（AC-1 第 2 项）", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    const chapter = byTitle(entries, "数据管道");
    const rs = await section(client, BIG_DOC, chapter, { doc_version: docVersion });
    const content = (rs.payload as { content: string }).content;
    expect(content).toContain("# 数据管道");
    expect(content).not.toContain("## 采集\n"); // 子节内容不进入 depth=0
    expect(rs.structure_level).toBe("full");
  });

  it("depth=1 含一级子节直接内容、不含二级内容；子节 size_bytes 与实际内容一致（叶节点）", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    const rs = await section(client, BIG_DOC, byTitle(entries, "数据管道"), {
      depth: 1,
      doc_version: docVersion,
    });
    const p = rs.payload as {
      content: string;
      children: Array<{ line: number; omitted: boolean }>;
      content_bytes: number;
    };
    expect(p.content).toContain("## 采集\n");
    // depth=1 包含一级子节（采集/加工）的直接内容，但不包含二级（方案N）的内容
    expect(p.content).not.toContain("### 采集方案1\n\n");
    expect(p.children.every((c) => !c.omitted)).toBe(true);

    // 叶节点的大纲规模与实读 content_bytes 必须逐字节相等，不再保留缩写时代的容差。
    const leaf = byTitle(entries, "采集方案1");
    const rsLeaf = await section(client, BIG_DOC, leaf, { doc_version: docVersion });
    const leafRead = (rsLeaf.payload as { content_bytes: number }).content_bytes;
    expect(leaf.size_bytes).toBe(leafRead);
  });

  it("大纲子树规模与 depth 实读内容精确相等（AC-1，自底向上聚合守卫）", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    // 选一个"子节点全为叶子"的节：depth=1 即覆盖其整棵子树，实读量可与子树规模直接对账
    const node = byTitle(entries, "## 采集");
    // 同名节在两份章节下各有一份，用行号范围把子节点限定在这一节的区间内（行号即天然坐标）
    const childIds = entries.filter(
      (n) =>
        n.title.startsWith("### 采集方案") &&
        n.line_range[0] > node.line_range[0] &&
        n.line_range[1] <= node.line_range[1],
    );
    expect(childIds.length).toBe(node.children_count);
    const rs = await section(client, BIG_DOC, node, { depth: 1, doc_version: docVersion });
    const read = (rs.payload as { content_bytes: number }).content_bytes;
    expect(read).toBe(node.size_bytes);
  });

  it("巨型节 >6000 字节 → 截断到段落边界，content_offset 循环续读拼接与原文全等（AC-1 第 4 项）", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    const giant = byTitle(entries, "巨型附录");

    let offset: number | undefined = undefined;
    let assembled = "";
    let guard = 0;
    for (;;) {
      const rs = await section(client, BIG_DOC, giant, {
        doc_version: docVersion,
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

  it("同一文档重复取目录 → 目录文本逐字一致；定位凭据由内容决定、与会话无关（AC-1 第 5 项）", async () => {
    const { client } = await setup();
    const a = await collectOutline(client, BIG_DOC);
    const b = await collectOutline(client, BIG_DOC);
    // 载体即文本，确定性最容易验：两份目录文本一字不差
    expect(outlineWire(structureOf(b.firstEnvelope))).toBe(outlineWire(structureOf(a.firstEnvelope)));
    // 行号范围同样不得漂移（它是入口定位凭据）
    expect(b.entries.map((n) => n.line_range.join("-"))).toEqual(a.entries.map((n) => n.line_range.join("-")));
    // 2026-11-27：section 响应不再回带 section_id（DESIGN 去掉wire上的section_id）。
    // 同一节两次独立调用仍必须读到同一段正文、同一行号范围——确定性改由可抄凭据承担。
    const target = byTitle(a.entries, "## 采集");
    const inA = await section(client, BIG_DOC, target, { doc_version: a.docVersion });
    const inB = await section(client, BIG_DOC, target, { doc_version: b.docVersion });
    expect("section_id" in (inA.payload as Record<string, unknown>)).toBe(false);
    expect("section_id" in (inB.payload as Record<string, unknown>)).toBe(false);
    expect((inB.payload as { line_range: [number, number] }).line_range).toEqual(
      (inA.payload as { line_range: [number, number] }).line_range,
    );
    expect((inB.payload as { section_path: string }).section_path).toBe(
      (inA.payload as { section_path: string }).section_path,
    );
    expect((inA.payload as { section_path: string }).section_path).toBe("数据管道 > 采集");
  });
});

describe("AC-1 附：大纲双闸与翻页（M2.5 B 组裁定 7/11 + 裁定 22）", () => {
  it("首窗「整次响应 ≤ 40 KB 且目录 ≤ 2000 行」，超闸时 truncated + next_outline_from_line 且可续读", async () => {
    const { client } = await setup();
    const { firstEnvelope, firstBytes, firstWire, firstTruncated, entries } = await collectOutline(client, MANY_DOC);
    const st = structureOf(firstEnvelope);
    expect(entries.length).toBeGreaterThan(outlineEntries(st).length); // 本文档必须真的需要翻页
    expect(firstTruncated).toBe(true);
    // 主闸量的是整次响应（含响应包装、评分、指南），不是大纲那块文本——把它排除在闸外等于白送
    expect(firstBytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(firstWire.split("\n").length).toBeLessThanOrEqual(CONFIG.outlineWindowMaxLines);
    expect(st.next_outline_from_line).toBeGreaterThan(1); // 游标就是行号，从 1 数（第 0 行不存在）
    expect(st.remaining_entries).toBe(entries.length - outlineEntries(st).length);
  });

  it("逼闸实证：2500 节手册必撞 40 KB 字节主闸（而非 2000 行次闸），remaining_entries 账对平且逐窗递减", async () => {
    // 2026-10-06 台账「五条恒绿」条 5：守卫语料里双闸从不咬（最大骨架一窗装完），闸只由
    // 手工 limits 的单测证明。本条用真实配置的合成大文档把闸逼出来，并断言**哪道闸先停**——
    // 「绿灯」必须是闸真的咬过。载体 MANY_DOC：2501 条两层目录 ≈90 KB，必然超闸。
    const { client } = await setup();
    const { firstEnvelope, firstBytes, firstWire, firstTruncated, entries, windows, docVersion } = await collectOutline(
      client,
      MANY_DOC,
    );
    expect(firstTruncated).toBe(true);
    expect(windows).toBeGreaterThan(1); // 闸真的咬了，不是一窗装完
    // 哪道闸先停：响应字节贴着主闸上限停下（窗口装满到再放一条就越闸），而物理行数离次闸
    // 还远（约千条 < 2000）⇒ 先咬的是字节闸。若是行闸先咬，字节数不会贴近上限
    expect(firstBytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(firstBytes).toBeGreaterThan(CONFIG.outlineWindowMaxBytes - 512);
    expect(firstWire.split("\n").length).toBeLessThan(CONFIG.outlineWindowMaxLines * 0.75);
    // remaining_entries 账要对平：首窗报出的还差条数 = 呈现序列总数 − 首窗实交条数，
    // 且下一窗的账随之递减（不重不漏由邻用例钉，这里钉的是"还差几条"这本账）
    const st = structureOf(firstEnvelope);
    expect(st.remaining_entries).toBe(entries.length - outlineEntries(st).length);
    const second = structureOf(
      await outline(client, MANY_DOC, { outline_from_line: st.next_outline_from_line!, doc_version: docVersion }),
    );
    expect(second.remaining_entries).toBe(st.remaining_entries - outlineEntries(second).length);
  });

  it("各窗拼接 = 完整呈现序列（不重、不漏、不错序），且每窗都如实报还差几条", async () => {
    const { client } = await setup();
    const { entries, windows, docVersion } = await collectOutline(client, MANY_DOC);
    const structure = structureOf(await outline(client, MANY_DOC, {}));
    expect(structure.total_sections).toBe(entries.length);
    expect(windows).toBeGreaterThan(1);
    // 行号范围是每条的天然主键；游标与它同一坐标系，故"下一窗首条的起始行"必须严格等于回传值
    const spans = entries.map((e) => `${e.line_range[0]}-${e.line_range[1]}`);
    expect(new Set(spans).size).toBe(spans.length);
    const second = structureOf(
      await outline(client, MANY_DOC, {
        outline_from_line: entries[1]!.line_range[0],
        doc_version: docVersion,
      }),
    );
    expect(`${outlineEntries(second)[0]!.line_range.join("-")}`).toBe(spans[1]);
  });

  it("游标落在某节中间 → 从起始行不早于它的那一条接着给，不回退重复交付", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    const mid = entries[1]!.line_range[0] + 1; // 第二条内部的某一行的行号：它的目录行印在更早那一行上
    const st = structureOf(await outline(client, BIG_DOC, { outline_from_line: mid, doc_version: docVersion }));
    expect(outlineEntries(st).map((e) => e.line_range[0])).toEqual(entries.slice(2).map((e) => e.line_range[0]));
  });

  it("大纲一窗装得下时不砍尾：remaining_entries=0 且 truncated=false（裁定 22③ 驳回「保头保尾丢中间」）", async () => {
    const { client } = await setup();
    const { entries, windows } = await collectOutline(client, BIG_DOC);
    // 载体换成 Markdown 目录行（裁定 20）+ 40 KB 主闸之后，2 万 token 级文档远在一窗之内
    expect(windows).toBe(1);
    const structure = structureOf(await outline(client, BIG_DOC));
    expect(structure.truncated).toBe(false);
    expect(structure.next_outline_from_line).toBeNull();
    expect(structure.remaining_entries).toBe(0);
    expect(entries).toHaveLength(structure.total_sections);
  });

  it("高分文档不折叠：呈现序列即完整大纲（条目数与节数一致）", async () => {
    const { client } = await setup();
    const { entries } = await collectOutline(client, BIG_DOC);
    const st = structureOf(await outline(client, BIG_DOC, {}));
    expect(st.presentation.form).not.toBe("flattened");
    expect(st.presentation.folded_below_level).toBeNull();
    expect(entries).toHaveLength(st.total_sections);
  });

  it("游标越过目录最后一条 → 空窗 + notice，不报错、不丢已交付部分", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, BIG_DOC);
    const beyond = await outline(client, BIG_DOC, {
      outline_from_line: entries[entries.length - 1]!.line_range[0] + 500,
      doc_version: docVersion,
    });
    const st = structureOf(beyond);
    expect(outlineEntries(st)).toHaveLength(0);
    expect(st.truncated).toBe(false);
    expect(st.next_outline_from_line).toBeNull();
    expect(beyond.notices?.join()).toContain("beyond the final outline entry");
  });

  it("低分不再触发折叠（2026-10-16 改判）：低分深树文档全树呈现，无折叠提示", async () => {
    const { client } = await setup();
    const opened = await outline(client, DEEP_RAMBLING);
    const st = structureOf(opened);
    const payload = opened.payload as OutlinePayload;
    expect("structure_quality" in payload).toBe(false); // 默认关：分数既不算也不出网
    expect(st.presentation.form).toBe("tree");
    expect(st.presentation.folded_below_level).toBeNull();
    expect(st.total_sections).toBe(outlineEntries(st).length); // 全树呈现，无折叠
  });
});

describe("大纲载体：Markdown 目录行（裁定 12 的 C 组被裁定 20 换掉载体，行式留给列表类负载）", () => {
  it("大纲载体是 Markdown 目录本身：一行一条、标题逐字等于源文件那一行（裁定 20）", async () => {
    const { client } = await setup();
    const opened = await outline(client, BIG_DOC);
    const st = structureOf(opened);
    expect(st.presentation.encoding).toBe("markdown");
    const lines = st.outline.split("\n");
    const entries = outlineEntries(st);
    const source = readFileSync(BIG_DOC, "utf8").split("\n");
    expect(lines).toHaveLength(entries.length);
    for (const [i, line] of lines.entries()) {
      const e = entries[i]!;
      expect(line.startsWith(`${e.title} {`)).toBe(true); // 标题原文打头，其后是尾注与 tags
      expect(line).toMatch(/ \{\d+-\d+ \d+ [\d.]+k?\}( \[[^\]]*\])?$/); // 尾注三项齐，批 B 起可跟 [tags]
      expect(source[e.line_range[0] - 1]).toBe(e.title); // 井号来自原文：不合成、也不丢
    }
    // 旧的 CSV 表头契约不再挂在大纲上（行式编码器 src/rowTable.ts 已于 2026-10-09 随裁定删除）
    expect(st.outline).not.toContain("section_id,title,level");
  });

  it("脏标题（逗号/引号混杂）在目录行里往返无损，按下钻取到的就是那一节", async () => {
    const { client } = await setup();
    const { entries, docVersion } = await collectOutline(client, HOSTILE_DOC);
    const dirty = entries.filter((e) => e.title.includes(",") || e.title.includes('"'));
    expect(dirty.length).toBeGreaterThan(0);
    const source = readFileSync(HOSTILE_DOC, "utf8").split("\n");
    for (const entry of dirty) {
      // 逗号与引号不再需要转义：载体没有分隔语义，整行就是标题原文（这是换载体的红利之一）
      expect(source[entry.line_range[0] - 1]).toBe(entry.title);
      const rs = await section(client, HOSTILE_DOC, entry, { doc_version: docVersion });
      expect((rs.payload as { content: string }).content).toContain(entry.title.replace(/^#+\s*/, ""));
    }
    expect(entries).toHaveLength(structureOf(await outline(client, HOSTILE_DOC, {})).total_sections);
  });

  it("目录行只有「标题 + 尾注」两段：正文首行不进目录（裁定 20③，开关默认关见裁定 21）", async () => {
    const { client } = await setup();
    const { docVersion, firstWire, entries } = await collectOutline(client, BIG_DOC);
    const source = readFileSync(BIG_DOC, "utf8").split("\n");
    for (const line of firstWire.split("\n")) {
      // 剥掉尾注与 tags 之后剩下的必须正好是一个标题行——中间夹不进正文
      expect(line.replace(/ \{\d+-\d+ \d+ [\d.]+k?\}( \[[^\]]*\])?$/, "").includes("{")).toBe(false);
    }
    // 还原出的条目 preview 恒为空：它压根不出网，不是"被瘦身掉了"
    expect(entries.every((e) => e.summary_preview === "")).toBe(true);
    // 而正文首行确实存在（section 里读得到），只是不进目录
    const leaf = entries.find((e) => e.children_count === 0)!;
    // 标题下一行常有空行，取标题之后第一行非空文本才是正文首行
    const body = source.slice(leaf.line_range[0], leaf.line_range[1]).find((l) => l.trim().length > 0)!;
    expect(body.trim().length).toBeGreaterThan(0);
    expect(firstWire.includes(body)).toBe(false);
    const rs = await section(client, BIG_DOC, leaf, { doc_version: docVersion });
    expect((rs.payload as { content: string }).content).toContain(body.trim().slice(0, 20));
  });
});

describe("AC-2 版本戳与缓存失效（2026-10-02 裁定 31：会话层退役，验收改以 doc_version 戳为锚）", () => {
  it("文件被外部修改 → 重新解析、版本戳变化；旧戳一律失败并说不归因（裁定 32 §7 改判 24/30）", async () => {
    const { client } = await setup();
    const before = await collectOutline(client, BIG_DOC);
    const spansBefore = before.entries.map((n) => n.line_range.join("-"));
    const anchor = byTitle(before.entries, "## 采集");
    // 末尾追加（mtime 变化）
    writeFileSync(BIG_DOC, readFileSync(BIG_DOC, "utf8") + "\n# 追加章节\n\n新增内容。\n", "utf8");
    // 无会话时代，"文件改了"对调用方的信号就是戳本身：重取目录拿到新戳
    const after = await collectOutline(client, BIG_DOC);
    expect(after.docVersion).not.toBe(before.docVersion);
    expect(after.entries.map((n) => n.line_range.join("-"))).toEqual([
      ...spansBefore,
      byTitle(after.entries, "追加章节").line_range.join("-"),
    ]);
    // 查无响应包装照常工作（裁定 31 后不再回带会话内文档清单，只回 requested 与可抄坐标）
    const miss = await call(client, "smart_read_section", {
      heading: "查无此节",
      path: BIG_DOC,
      doc_version: after.docVersion,
    });
    expect((miss.payload as { requested: string }).requested).toBe("查无此节");
    expect(miss.error).toContain("Copyable coordinates");
    // 带**新**戳的 section 可用
    const appended = byTitle(after.entries, "追加章节");
    const rs = await section(client, BIG_DOC, appended, { doc_version: after.docVersion });
    expect((rs.payload as { content: string }).content).toContain("# 追加章节");
    // 拿旧戳 + 旧行号（文件改过）→ 裁定 32 §7：一律失败，不软照读。
    // 旧口径会拿当前版本照读、只在 notices 里报一句；旧行号切新版本本就不该允许。
    const stale = await section(client, BIG_DOC, anchor, {
      doc_version: before.docVersion,
    });
    expect(stale.payload).toBeNull();
    // 措辞仍不归因（只说戳对不上，不点名是哪枚戳），且不许下"文件版本没变"的断言
    expect(stale.error).toContain("doc_version does not match the current version");
    expect(stale.error).toContain("may belong to another document");
    expect(stale.error).not.toContain("file version is unchanged");
    // 文档已解析在手 ⇒ 档位照实为 full（裁定 32 §3.1）
    expect(stale.structure_level).toBe("full");
    // 仍告诉它怎么重取整份目录拿新戳
    expect((stale.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);
    // 拿新戳重取目录后，同一节照读正常（合法路径没被堵死）
    const refreshed = await collectOutline(client, BIG_DOC);
    const reRead = await section(client, BIG_DOC, byTitle(refreshed.entries, "## 采集"), {
      doc_version: refreshed.docVersion,
    });
    expect((reRead.payload as { content: string }).content).toContain("# 采集");
  });

  it("F3：解析缓存四计数自洽（同版本重复装载只算命中、不算重建）", async () => {
    // 观察窗：进程级缓存的 snapshot（走完整 MCP 链路记账）
    const rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
    const { client } = await setup(rt);
    const opened = await outline(client, BIG_DOC);
    await outline(client, BIG_DOC, {});
    await section(client, BIG_DOC, byTitle(outlineEntries(structureOf(opened)), "数据管道"), {
      doc_version: opened.doc_version!,
    });
    const stats = rt.parseCache.snapshot();
    expect(Object.keys(stats).sort()).toEqual(["evictions", "hits", "misses", "rebuilds"]);
    expect(stats.misses).toBe(1); // 只有首次真解析
    expect(stats.hits).toBe(2);
    expect(stats.rebuilds).toBe(0);
    expect(stats.evictions).toBe(0);
  });

  it("F6（裁定 2）：解析产物跨调用共享——同版本重复访问不重新解析", async () => {
    // 观察窗：进程级缓存的 snapshot（同一口径）；裁定 31 后没有"会话"，共享是天然事实
    const rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
    const { client } = await setup(rt);
    const a = await outline(client, BIG_DOC);
    await section(client, BIG_DOC, byTitle(outlineEntries(structureOf(a)), "数据管道"), {
      doc_version: a.doc_version!,
    });
    await outline(client, BIG_DOC);

    const stats = rt.parseCache.snapshot();
    expect(stats.misses).toBe(1); // 全进程只解析过一次
    expect(stats.hits).toBeGreaterThanOrEqual(1); // 后续调用直接复用产物
  });

  it("LRU 淘汰后再次访问透明回源：同戳同目录且重新计入 miss（AC-2）", async () => {
    const rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
    const { client } = await setup(rt);
    const gates = CONFIG as unknown as { parseCacheByteBudget: number };
    const originalBudget = gates.parseCacheByteBudget;
    try {
      const first = await outline(client, BIG_DOC);
      gates.parseCacheByteBudget = rt.parseCache.weightBytes;
      await outline(client, HOSTILE_DOC);
      expect(rt.parseCache.snapshot().evictions).toBeGreaterThan(0);

      const reloaded = await outline(client, BIG_DOC);
      expect(reloaded.error).toBeUndefined();
      expect(reloaded.doc_version).toBe(first.doc_version);
      expect(structureOf(reloaded).outline).toBe(structureOf(first).outline);
      expect(rt.parseCache.snapshot().misses).toBe(3);
    } finally {
      gates.parseCacheByteBudget = originalBudget;
    }
  });
});

describe("AC-3 降级路径（M2 已覆盖部分）", () => {
  it("无标题散文 → paragraphs 档位，chunk 可读，structure_level_reason 非空，doc_meta 保住主题线索", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}no-heading-prose.md`);
    expect(opened.structure_level).toBe("paragraphs");
    expect(opened.structure_level_reason).toContain("grouped by paragraphs");
    expect((opened.payload as OutlinePayload).doc_meta!.title).toBeTruthy();
    // 降级列表同样是 flattened，走同一套 outline_from_line 翻页（§5.2-5）
    expect(structureOf(opened).presentation.form).toBe("flattened");
    // 降级列表同样是 Markdown 目录行，入口同样是行号（伪标题不带井号）
    const first = outlineEntries(structureOf(opened))[0]!;
    const chunk = await section(client, `${FIXTURES}no-heading-prose.md`, first, {
      doc_version: opened.doc_version!,
    });
    expect((chunk.payload as { content: string }).content.length).toBeGreaterThan(0);
    // 2026-11-27：降级 chunk 也不再回带 section_id。它的"伪节"身份由 section_path 的假名承担
    // （降级段落组用「(Paragraph group N)」，与 breadcrumb 的 title 同形），不是靠 null
    expect("section_id" in (chunk.payload as Record<string, unknown>)).toBe(false);
    expect((chunk.payload as { section_path: string }).section_path).toBe("(Paragraph group 1)");
  });

  it("长散文按预算累加成组：chunk 数量级下降、单 chunk 一跳读完（§5.2）", async () => {
    const { client } = await setup();
    const source = readFileSync(PROSE_DOC, "utf8");
    const paraCount = source.split("\n\n").length;
    const { entries, docVersion } = await collectOutline(client, PROSE_DOC);

    expect(entries.length).toBeLessThan(paraCount / 3); // 旧实现是一段一 chunk，累加封组后必须降量级
    // 组区间按文档序、互不重叠、首尾闭合（块内不切的端到端面）
    expect(entries[0]!.line_range[0]).toBe(1);
    expect(entries[entries.length - 1]!.line_range[1]).toBe(source.split("\n").length);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i - 1]!.line_range[1]).toBeLessThan(entries[i]!.line_range[0]);
    }
    // 组预算刻意小于读预算：正常组一次即读完，只有超大块才需要续读
    expect(entries.every((e) => e.size_bytes <= CONFIG.sectionByteBudget)).toBe(true);
    const first = await section(client, PROSE_DOC, entries[0]!, { doc_version: docVersion });
    expect((first.payload as { truncated: boolean }).truncated).toBe(false);
    expect((first.payload as { content: string }).content.length).toBeGreaterThan(0);
  });

  it("降级：单个超预算块独占一组，靠 content_offset 续读闭环读完（§5.2-2）", async () => {
    const { client } = await setup();
    const source = readFileSync(HUGE_PROSE_DOC, "utf8");
    const { entries, docVersion } = await collectOutline(client, HUGE_PROSE_DOC);
    const huge = entries.find((e) => e.size_bytes > CONFIG.sectionByteBudget);
    expect(huge).toBeDefined();
    // 独占：整组行区间就是那一个块（前后小段不与之同组）
    expect(huge!.line_range).toEqual([3, source.split("\n").length - 2]);

    let offset: number | undefined = undefined;
    let assembled = "";
    let hops = 0;
    for (;;) {
      const rs = await section(client, HUGE_PROSE_DOC, huge!, {
        doc_version: docVersion,
        ...(offset !== undefined ? { content_offset: offset } : {}),
      });
      const p = rs.payload as { content: string; truncated: boolean; next_content_offset: number | null };
      assembled += p.content;
      hops++;
      if (!p.truncated) break;
      offset = p.next_content_offset!;
      if (hops > 60) throw new Error("续读未收敛");
    }
    const expected = source
      .split("\n")
      .slice(huge!.line_range[0] - 1, huge!.line_range[1])
      .join("\n");
    expect(hops).toBeGreaterThan(1); // 真的需要多跳，否则这条用例没验到续读
    expect(assembled).toBe(expected);
  });

  it("空文件 → structure_level: none 响应，不抛异常（裁定 32：空文件没有任何结构，none 是真话）", async () => {
    const { client } = await setup();
    const envelope = await outline(client, `${FIXTURES}empty.md`);
    expect(envelope.structure_level).toBe("none");
    expect(envelope.structure_level_reason).toBeTruthy();
    // 成功响应恒不带 error（裁定 32 §2.2：error 的有无是判定失败的唯一依据）
    expect(envelope.error).toBeUndefined();
    expect((envelope.payload as OutlinePayload).doc_meta!.title).toBeTruthy();
  });

  it("50 行小文件首次调用返回 overview 目录，而不是全文（AC-3）", async () => {
    const { client } = await setup();
    const path = `${FIXTURES}small-50-lines.md`;
    const source = readFileSync(path, "utf8");
    expect(source.length).toBeGreaterThan(0);
    const envelope = await outline(client, path);
    const payload = envelope.payload as OutlinePayload;
    expect(envelope.error).toBeUndefined();
    expect(envelope.structure_level).toBe("full");
    expect(outlineEntries(payload.structure).length).toBeGreaterThan(0);
    expect(payload.structure.outline).toContain("# 小型文档 fixture");
    expect(payload.structure.outline).not.toContain("这是一个约 50 行的标准 Markdown 文档");
    expect(payload).not.toHaveProperty("content");
  });

  it("section 行号不在任何节内 → in-band 失败响应包装给出可抄出口，不抛异常（档位照实 full）", async () => {
    const { client } = await setup();
    const opened = await outline(client, `${FIXTURES}structured-3-levels.md`);
    const rs = await section(client, `${FIXTURES}structured-3-levels.md`, 999_999, {
      doc_version: opened.doc_version!,
    });
    expect(rs.structure_level).toBe("full");
    expect(rs.error).toContain("outside every section range");
    // 2026-10-09 台账 P2尾巴③：失败文案里的文档路径过 displayPath（win32 正斜杠、POSIX 原样）
    expectDisplayPath(rs.error!, `${FIXTURES}structured-3-levels.md`);
    // 失败也必须给出口：叫 Agent 回去取目录，而不是抛个错就完事
    expect((rs.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);
  });
});

describe("失败文案的路径印刷（2026-10-09 台账 P2尾巴③）：错误原因里的路径一律过 displayPath", () => {
  it("文件不存在：原因印 displayPath 形态（win32 正斜杠、POSIX 原样）", async () => {
    const { client } = await setup();
    const ghost = `${TMP}no-such-file.md`;
    const e = await outline(client, ghost);
    expect(e.structure_level).toBe("none");
    expect(e.error).toContain("File not found or inaccessible");
    expectDisplayPath(e.error!, ghost);
  });

  it("目录伪装成 .md：读取失败原因印 displayPath 形态", async () => {
    const { client } = await setup();
    const dirAsMd = `${TMP}not-a-file.md`;
    mkdirSync(dirAsMd, { recursive: true }); // stat 能过、readFile 抛 EISDIR——走「文件读取失败」支
    const e = await outline(client, dirAsMd);
    expect(e.structure_level).toBe("none");
    expect(e.error).toContain("Failed to read file");
    expectDisplayPath(e.error!, dirAsMd);
  });

  it("空文件里按行号定位：「没有任何可定位的章节」原因印 displayPath 形态", async () => {
    const { client } = await setup();
    const empty = `${FIXTURES}empty.md`;
    const opened = await outline(client, empty);
    expect(opened.structure_level).toBe("none"); // 前提：空文件无可读结构
    const rs = await section(client, empty, 1, { doc_version: opened.doc_version! });
    expect(rs.error).toContain("no locatable sections");
    expectDisplayPath(rs.error!, empty);
  });
});

describe("§6 结构保真端到端（D 组）", () => {
  const TITLE_DOC = `${FIXTURES}title-fidelity.md`;

  it("文档头不产章节、不进 id，frontmatter 信息区与大纲分家（裁定 19）", async () => {
    const { client } = await setup();
    const { firstEnvelope, entries } = await collectOutline(client, TITLE_DOC);
    const payload = firstEnvelope.payload as OutlinePayload;
    expect(payload.frontmatter?.fields).toEqual({
      title: "部署手册",
      date: "2026-09-14",
      tags: "[ops, mcp]",
      draft: "false",
    });
    // frontmatter 信息区不再住在文件物理事实里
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
    const rs = await section(client, TITLE_DOC, byTitle(outlineEntries(structureOf(opened)), "含**粗体**"), {
      doc_version: opened.doc_version!,
    });
    const p = rs.payload as { section_path: string; content: string };
    expect(p.section_path).toBe("第一章 架构总览 > 含**粗体**与`行内代码`的标题 ##");
    expect(p.content).toContain("这段是代码块之后的第一个段落");
  });

  it("降级文档的名字用文件名，不拿内部段落组标签冒充（裁定 19）", async () => {
    const { client } = await setup();
    const opened = await outline(client, PROSE_DOC);
    const payload = opened.payload as OutlinePayload;
    expect(payload.doc_meta?.title).toBe("prose-long.md");
    expect(payload.doc_meta?.title).not.toContain("Paragraph group");
    // 失败响应包装照常工作（裁定 31 起不再回带会话内文档清单，只回 requested 与可抄坐标）
    const missed = await section(client, PROSE_DOC, 999_999, {
      doc_version: opened.doc_version!,
    });
    expect(missed.structure_level).toBe("paragraphs"); // 降级文档查无 ⇒ 档位是 paragraphs（真实值），不是 none
    expect(missed.error).toContain("outside every section range");
    expectDisplayPath(missed.error!, PROSE_DOC); // 台账 P2尾巴③：失败文案路径过 displayPath
  });
});

describe("§6b frontmatter 原文按需返回（DESIGN 20261116）", () => {
  const TITLE_DOC = `${FIXTURES}title-fidelity.md`;

  it("默认不返回原文：fields 照常、raw 缺席、raw_omitted_chars = 原文全长，hint 含可照抄调用", async () => {
    const { client } = await setup();
    const opened = await outline(client, TITLE_DOC);
    const fm = (opened.payload as OutlinePayload).frontmatter!;
    const full = "title: 部署手册\ndate: 2026-09-14\ntags: [ops, mcp]\ndraft: false\nowner:\n  name: 张三";
    // 默认没要原文：raw 缺席，fields 照常（含挑不出的嵌套条目 owner 缺失）
    expect(fm.raw).toBeUndefined();
    expect(fm.fields.owner).toBeUndefined();
    // 没要原文时丢失量就是全文长度（全没给），调用方据此判断原文有多重、要不要再要
    expect(fm.raw_omitted_chars).toBe(full.length);
    // raw_omitted_chars>0 ⇒ next_actions_hint 含一条可照抄的 frontmatter_raw=true 调用
    const hints = opened.next_actions_hint ?? [];
    const rawHint = hints.find((h) => h.includes("frontmatter_raw=true"));
    expect(rawHint).toBeTruthy();
    expect(rawHint!).toContain("smart_read_outline(");
    expect(rawHint!).toContain(JSON.stringify(forwardSlash(TITLE_DOC)));
  });

  it("frontmatter_raw:true 返回逐字原文，未超限时 raw_omitted_chars=0 且无补取 hint", async () => {
    const { client } = await setup();
    const opened = await outline(client, TITLE_DOC, { frontmatter_raw: true });
    const fm = (opened.payload as OutlinePayload).frontmatter!;
    // 逐字原文，不含两侧分隔线；owner 是嵌套结构，键值挑不出，但原文带得回
    expect(fm.raw).toBe("title: 部署手册\ndate: 2026-09-14\ntags: [ops, mcp]\ndraft: false\nowner:\n  name: 张三");
    expect(fm.fields.owner).toBeUndefined();
    expect(fm.raw_omitted_chars).toBe(0);
    // 未超限 ⇒ 原文完整交付，无需补取提示（不应出现 frontmatter_raw 的补取调用）
    const hints = opened.next_actions_hint ?? [];
    expect(hints.some((h) => h.includes("frontmatter_raw=true"))).toBe(false);
  });

  it("frontmatter_raw:true 超字符上限：按行边界截断并报被切字符数；默认则报原文全长", async () => {
    const { client } = await setup();
    const full = readFileSync(HUGE_FM_DOC, "utf8").split("---")[1]!.trim();
    // 默认：不返原文，丢失量 = 原文全长（远大于 4000）；且提示可传 frontmatter_raw=true 取全文
    const plain = await outline(client, HUGE_FM_DOC);
    const plainFm = (plain.payload as OutlinePayload).frontmatter!;
    expect(plainFm.raw).toBeUndefined();
    expect(plainFm.raw_omitted_chars).toBe(full.length);
    expect((plain.next_actions_hint ?? []).some((h) => h.includes("frontmatter_raw=true"))).toBe(true);
    // true：返回截断后的原文，截断量 + 已给长度 = 原文全长
    const opened = await outline(client, HUGE_FM_DOC, { frontmatter_raw: true });
    const fm = (opened.payload as OutlinePayload).frontmatter!;
    const raw = fm.raw!;
    expect(raw.length).toBeLessThanOrEqual(CONFIG.frontmatterRawCharLimit);
    // 丢失量就是丢失量：给回多少 + 欠多少 = 原文全长（布尔位做不到这件事）
    expect(raw.length + fm.raw_omitted_chars).toBe(full.length);
    expect(fm.raw_omitted_chars).toBeGreaterThan(0);
    // 断口不落在半条键值上：末条必须是完整一行，且不以换行结尾
    expect(raw.endsWith("\n")).toBe(false);
    expect(raw.split("\n").pop()).toMatch(/^note_\d+: (?:细节){15}$/);
    // 开头不丢：第一行仍是 title，Agent 不会因为截断丢掉主题线索
    expect(raw.startsWith("title: 巨型frontmatter 信息区\n")).toBe(true);
    expect(fm.fields.title).toBe("巨型frontmatter 信息区");
    // 已传 true 仍超限 ⇒ 再传 true 是空操作，hint 不得再出现 frontmatter_raw=true 的补取调用
    const hints = opened.next_actions_hint ?? [];
    expect(hints.some((h) => h.includes("frontmatter_raw=true"))).toBe(false);
    // 改为可执行指引：说明超 4000 上限按行截断，并指向按行号读文头零散行（section_line=1）
    const truncatedHint = hints.find((h) => h.includes("4000"));
    expect(truncatedHint).toBeTruthy();
    expect(truncatedHint!).toContain("smart_read_section(section_line=1");
    expect(truncatedHint!).toContain(JSON.stringify(forwardSlash(HUGE_FM_DOC)));
  });

  it("无 frontmatter 的文档：payload.frontmatter 在两种参数下都缺席（不是空壳）", async () => {
    const { client } = await setup();
    const [plain, withRaw] = await Promise.all([
      outline(client, BIG_DOC),
      outline(client, BIG_DOC, { frontmatter_raw: true }),
    ]);
    for (const opened of [plain, withRaw]) {
      const payload = opened.payload as OutlinePayload;
      expect("frontmatter" in payload).toBe(false);
      expect("frontmatter" in payload.file_meta).toBe(false);
    }
  });
});

describe("§4.2 大目录先给骨架（2026-09-22 裁定）", () => {
  it("90 节的三层目录：首窗全是前两层，折叠是规模触发（评分触发面已退役，2026-10-16）", async () => {
    const { client } = await setup();
    const opened = await outline(client, SKELETON_DOC);
    const p = opened.payload as OutlinePayload;
    expect(p.structure.total_sections).toBe(90); // 折叠不改口全文结构
    expect(p.structure.max_depth).toBe(3);
    expect(p.structure.presentation).toMatchObject({
      form: "flattened",
      folded_below_level: CONFIG.outlineFoldKeepLevels,
    });
    const first = outlineEntries(p.structure);
    expect(first.every((e) => e.level <= CONFIG.outlineFoldKeepLevels)).toBe(true);
    expect(first.length).toBeGreaterThan(13); // 骨架视角比细目视角装得多（旧行为首窗 13 条）
    // 裁定 22 的契约承诺：折叠线在前、双闸在后，压完骨架的目录**一窗就给完整份**，不砍尾
    expect(p.structure.truncated).toBe(false);
    expect(p.structure.remaining_entries).toBe(0);
  });

  it("折叠不撤走访问路径：提示语给出 depth=1，展开后第三层真能读到", async () => {
    const { client } = await setup();
    const opened = await outline(client, SKELETON_DOC);
    expect((opened.next_actions_hint ?? []).some((h) => h.includes("depth=1"))).toBe(true);
    const parent = outlineEntries((opened.payload as OutlinePayload).structure).find(
      (e) => e.level === CONFIG.outlineFoldKeepLevels && e.children_count > 0,
    )!;
    const rs = await section(client, SKELETON_DOC, parent, {
      depth: 1,
      doc_version: opened.doc_version!,
    });
    const p = rs.payload as { content: string; children: Array<{ level: number; title: string }> };
    expect(p.children.length).toBeGreaterThan(0);
    expect(p.content).toContain("### ");
  });
});

describe("§3.1.5 跨工具文档解析规则（裁定 10；2026-09-28 裁定 28：path 必填、焦点机制退役）", () => {
  it("两份文档连行号都一模一样 → 各带各的 path 各读各的，错配的版本戳按不归因措辞明说（裁定 32 §7）", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const b = await outline(client, DUP_B);
    const lineA = outlineEntries(structureOf(a))[0]!.line_range[0];
    const lineB = outlineEntries(structureOf(b))[0]!.line_range[0];
    // 行号字面量相同（两份文档逐字节同构），区分只能靠 path——裁定 28 后它必填，串台无从发生
    expect(lineA).toBe(lineB);
    expect(a.doc_version).not.toBe(b.doc_version);

    const rsA = await section(client, DUP_A, lineA, { doc_version: a.doc_version! });
    const rsB = await section(client, DUP_B, lineB, { doc_version: b.doc_version! });
    expect((rsA.payload as { content: string }).content).toContain("甲的引言内容");
    expect((rsB.payload as { content: string }).content).toContain("乙的引言内容");
    // 2026-11-27：section 响应不再回带 section_id（该字段已从 wire 移除）。
    // 跨文档不串台改由 section_path 断言：两份文档标题路径相同 ⇒ 路径字面量相同，内容各读各的
    expect((rsA.payload as { section_path: string }).section_path).toBe(
      (rsB.payload as { section_path: string }).section_path,
    );
    expect("section_id" in (rsA.payload as Record<string, unknown>)).toBe(false);
    expect("section_id" in (rsB.payload as Record<string, unknown>)).toBe(false);

    // 拿 A 的版本戳去开 B → 裁定 32 §7：一律失败。措辞仍不归因，正是这条用例当年要防的那个歧义
    // （服务端分不出"文件改了"与"戳来自别份文档"，两种可能都摆上、不点名戳值）
    const cross = await section(client, DUP_B, lineA, { doc_version: a.doc_version! });
    expect(cross.payload).toBeNull();
    expect(cross.error).toContain("doc_version does not match the current version");
    expect(cross.error).toContain("may belong to another document");
    expect(cross.error).not.toContain("file version is unchanged");
    // 读的是 B（path 说了算）⇒ 档位是 B 的真实档位 full，不是 none（裁定 32 §3.1）
    expect(cross.structure_level).toBe("full");
  });

  it("行号不在文档内 → in-band 响应包装给出可抄坐标（协议层不报错；裁定 31 起不再列会话内文档清单）", async () => {
    const { client } = await setup();
    const b = await outline(client, DUP_B, {});
    const rs = await section(client, DUP_B, 999_999, { doc_version: b.doc_version! });
    expect(rs.structure_level).toBe("full");
    expect(rs.error).toContain("outside every section range");
    expectDisplayPath(rs.error!, DUP_B); // 台账 P2尾巴③：失败文案路径过 displayPath
    const payload = rs.payload as { requested: string };
    expect(payload.requested).toBe("999999");
    // hint 指向真工具名且 path 写实（裁定 28：hint 里的每个值都必须让调用能直接成功）
    expect((rs.next_actions_hint ?? []).some((h) => h.includes("smart_read_outline(path="))).toBe(true);
    expect(
      (rs.next_actions_hint ?? []).some(
        (h) => h.startsWith("smart_read_section(") && h.includes(`path=${JSON.stringify(forwardSlash(DUP_B))}`),
      ),
    ).toBe(true);
  });

  it("search 搜的就是 path 指定的那份（跨文档搜索 v1 不提供）", async () => {
    const { client } = await setup();
    const a = await outline(client, DUP_A);
    const b = await outline(client, DUP_B, {});
    const hitB = await search(client, DUP_B, "共享标题", {});
    expect(hitB.doc_version).toBe(b.doc_version);
    // 批 B 落地后的真实行为：grep 式命中清单，path 指定的 B 的标题行命中
    const payload = hitB.payload as { total_hits: number; results: string; truncated: boolean };
    expect(payload.total_hits).toBeGreaterThan(0);
    expect(payload.results).toContain("exact:");
    expect(payload.results).toContain("# 共享标题 {1-");
    // 换 path 即换文档：A 的命中回带 A 的版本戳
    const hitA = await search(client, DUP_A, "共享标题", {});
    expect(hitA.doc_version).toBe(a.doc_version);
  });
});

describe("§7.3 G 组安全边界（M2 之前任意文件皆可读）", () => {
  it("G1：非 Markdown、二进制伪装 .md 全部 Level 2 拒绝且不抛异常，内容不外泄", async () => {
    const { client } = await setup();
    for (const p of [`${TMP}tool.py`, `${TMP}secret.env`, `${TMP}report.pdf`, `${FIXTURES}binary-as-md.md`]) {
      const e = await outline(client, p);
      expect(e.structure_level).toBe("none");
      expect(e.error).toBeTruthy();
      expect(e.payload).toBeNull();
      expect(JSON.stringify(e)).not.toContain("sk-should-never-be-read"); // 密钥原文一个字节都不出去
    }
  });

  it("G2：超过大小上限即拒（原因含实际上限），调高上限后同一文件可读", async () => {
    const strict = await setup(
      new Runtime({ configPath: writeConfig("cap-1k", JSON.stringify({ maxFileSizeBytes: 1024 })) }),
    );
    const denied = await outline(strict.client, OVERSIZE_DOC);
    expect(denied.structure_level).toBe("none");
    expect(denied.error).toContain("exceeds the 1024-byte limit");
    // 2026-10-09 台账 P2尾巴③：被拒文件与配置文件两处的路径都过 displayPath（win32 不裸印反斜杠）
    expectDisplayPath(denied.error!, OVERSIZE_DOC);
    expectDisplayPath(denied.error!, join(TMP, "cap-1k.json"));
    const loose = await setup(
      new Runtime({ configPath: writeConfig("cap-big", JSON.stringify({ maxFileSizeBytes: 10_000_000 })) }),
    );
    expect((await outline(loose.client, OVERSIZE_DOC)).structure_level).toBe("full");
  });

  it("G3：白名单生效后目录外一律业务失败；没有配置文件时全放行", async () => {
    const inside = `${TMP}bom.md`;
    const outside = `${FIXTURES}structured-3-levels.md`;
    const w = await setup(
      new Runtime({ configPath: writeConfig("allow-tmp", JSON.stringify({ allowedDirs: [TMP] })) }),
    );
    expect((await outline(w.client, inside)).structure_level).toBe("full");
    const denied = await outline(w.client, outside);
    expect(denied.structure_level).toBe("none");
    expect(denied.error).toContain("outside the allowlist");
    // G4 裁定：本地进程不脱敏路径，绝对路径是有用的排障信息；
    // 2026-10-09 台账 P2尾巴③：但印刷一律过 displayPath（win32 转正斜杠，不脱敏不等于裸印反斜杠）
    expectDisplayPath(denied.error!, outside);
    const open = await setup(); // 默认无配置文件
    expect((await outline(open.client, outside)).structure_level).toBe("full");
  });

  it("G3 失效方向：配置文件损坏 ⇒ 安全项 fail-closed，连正常文档也拒读", async () => {
    const broken = writeConfig("broken", `{ "allowedDirs": [`);
    const { client } = await setup(new Runtime({ configPath: broken }));
    const e = await outline(client, BIG_DOC);
    expect(e.structure_level).toBe("none");
    expect(e.error).toContain("fail-closed");
    expectDisplayPath(e.error!, broken); // 台账 P2尾巴③：fail-closed 原因里的配置路径同样过 displayPath
  });

  it("开态端到端（裁定 21）：配置文件打开开关 ⇒ 目录行数 = 条目数 + 叶子数，追加行可还原且 {N} 指向源文件那句", async () => {
    // 这条路此前零覆盖：配置文件 → AccessPolicy → router → renderOutline，任何一环断掉开态都静默退回关态
    const { client } = await setup(
      new Runtime({ configPath: writeConfig("first-line-on", JSON.stringify({ outlineFirstLineEnabled: true })) }),
    );
    const e = await outline(client, BIG_DOC);
    expect(e.structure_level).toBe("full");
    const st = structureOf(e);
    expect(st.truncated).toBe(false); // BIG_DOC 单窗装得下，追加行全在这一窗
    const wire = st.outline.split("\n");
    const rows = wire.filter((l) => l.startsWith("- "));
    // 追加行可被目录行读者还原：`- ` 行归到上一条，条目数不因开态多算
    const entries = outlineEntries(st);
    const leaves = entries.filter((n) => n.children_count === 0);
    expect(entries.some((n) => n.children_count > 0)).toBe(true); // 有父节也有叶子，两态都走到
    expect(leaves.length).toBeGreaterThan(0);
    expect(wire).toHaveLength(entries.length + leaves.length);
    expect(rows).toHaveLength(leaves.length);
    expect(leaves.every((n) => n.preview_line > 0 && n.summary_preview.length > 0)).toBe(true);
    // 真源是 BIG_DOC 原文：每个叶子的 {N} 必须是源文件第 N 行，内容 = 那行前 40 字（超出带省略号）
    const srcLines = readFileSync(BIG_DOC, "utf8").split("\n");
    const clip = (text: string): string => {
      const chars = Array.from(text);
      return chars.length > CONFIG.outlineFirstLineChars
        ? `${chars.slice(0, CONFIG.outlineFirstLineChars).join("")}…`
        : text;
    };
    for (const leaf of leaves) {
      const at = leaf.preview_line;
      expect(srcLines[at - 1]?.trim().length).toBeGreaterThan(0);
      expect(wire).toContain(`- ${clip(srcLines[at - 1]!.trim())} {${at}}`);
    }
  });

  it("缺陷 1 回归（2026-10-06）：outlineFirstLineChars 必须进建缓存支——compact 满配成本按配置值算，不是默认 40", async () => {
    // 复发根因：同一常量有两个消费点（建缓存算 compact 成本、翻页渲染截断），2026-09-25 只接了渲染支。
    // 修复前 buildParsedDoc 从签名起就没有长度形参，renderOutline 的默认参数把它静默兜成 40：
    // 配了 120 也按 40 算满配成本，本该降 compact 的文档停在 tree 档，且随解析缓存烧住。
    // 载体构造：10 个叶子节、每节只有一句 150 字正文——满配成本按 40 算 ≈0.31（不降档），
    // 按 120 算 ≈0.83（应降 compact 并整句收掉追加行）。
    const docPath = `${TMP}first-line-chars.md`;
    writeFileSync(
      docPath,
      Array.from({ length: 10 }, (_, i) => `## 节${i}\n\n${"填".repeat(150)}`).join("\n\n") + "\n",
      "utf8",
    );
    const wide = await setup(
      new Runtime({
        configPath: writeConfig(
          "first-line-120",
          JSON.stringify({ outlineFirstLineEnabled: true, outlineFirstLineChars: 120 }),
        ),
      }),
    );
    const e = await outline(wide.client, docPath);
    const st = structureOf(e);
    expect(st.presentation.form).toBe("compact"); // 修复前是 tree（红）
    expect(st.outline.includes("\n- ")).toBe(false); // compact 档把那句正文首行整句收掉
    expect(e.notices?.some((n) => n.includes("Presentation is compact"))).toBe(true);
    // 同一文档换个配置走默认 40：满配成本低估消失，停在 tree 档且追加行在——证明驱动因素是配置值本身
    const narrow = await setup(
      new Runtime({ configPath: writeConfig("first-line-40", JSON.stringify({ outlineFirstLineEnabled: true })) }),
    );
    const e2 = await outline(narrow.client, docPath);
    const st2 = structureOf(e2);
    expect(st2.presentation.form).toBe("tree");
    expect(st2.outline.includes("\n- ")).toBe(true);
    expect(e2.notices?.some((n) => n.includes("Presentation is")) ?? false).toBe(false);
  });

  it("BOM 不污染标题保真与行号（D 组保真的连带面）", async () => {
    const { client } = await setup();
    const e = await outline(client, `${TMP}bom.md`);
    const entries = outlineEntries(structureOf(e));
    expect(entries[0]!.title).toBe("# BOM 开头的标题");
    expect(entries[0]!.line_range[0]).toBe(1);
  });
});

describe("按需惰性建索引与大纲呈现（CLI / 单工具直达路径跳过无关分词）", () => {
  it("section → regex search → term search → outline 分阶段惰性累加缓存权重，且与 outline 先行的结果及终态权重逐字全等", async () => {
    const absentCfg = join(TMP, "absent-lazy-config.json");
    const rtLazy = new Runtime({ configPath: absentCfg });
    const { client: lazyClient } = await setup(rtLazy);

    // 1. 冷直读普通章节：仅建语法树与行归属骨架，不建 bigram 词表也不跑 ICU 词切
    const secEnv = await section(lazyClient, BIG_DOC, 1, { doc_version: "unverified" });
    expect(secEnv.error).toBeUndefined();
    const skeletonWeight = rtLazy.parseCache.weightBytes;
    expect(skeletonWeight).toBeGreaterThan(0);

    // 2. 正则搜索：只扫行骨架，不触发任何词表填充，缓存权重保持骨架水位不变
    const regexEnv = await search(lazyClient, BIG_DOC, "/platform/");
    expect(regexEnv.error).toBeUndefined();
    expect(rtLazy.parseCache.weightBytes).toBe(skeletonWeight);

    // 3. 词检索：按需填充 bigram/unigram 词表，仍跳过 ICU 词切与大纲渲染
    const termEnv = await search(lazyClient, BIG_DOC, "platform");
    expect(termEnv.error).toBeUndefined();
    const afterSearchWeight = rtLazy.parseCache.weightBytes;
    expect(afterSearchWeight).toBeGreaterThan(skeletonWeight);

    // 4. 取大纲：按需补建 ICU 词频表 + tags + 折叠呈现序列
    const outlineAfter = await outline(lazyClient, BIG_DOC);
    expect(outlineAfter.error).toBeUndefined();
    const fullWeight = rtLazy.parseCache.weightBytes;
    expect(fullWeight).toBeGreaterThan(afterSearchWeight);

    // 对照组：传统 outline 先行路径（此时跳过 bigram 检索词表，权重介于骨架与全满之间）
    const rtEagerOutline = new Runtime({ configPath: absentCfg });
    const { client: eagerClient } = await setup(rtEagerOutline);
    const outlineFirst = await outline(eagerClient, BIG_DOC);
    expect(rtEagerOutline.parseCache.weightBytes).toBeGreaterThan(skeletonWeight);
    expect(rtEagerOutline.parseCache.weightBytes).toBeLessThan(fullWeight);

    // 再跑一次词检索后，两条不同调用顺序的终态缓存权重与交付产物逐字节收敛全等
    const termAfterOutline = await search(eagerClient, BIG_DOC, "platform");
    expect(rtEagerOutline.parseCache.weightBytes).toBe(fullWeight);
    expect(outlineAfter.payload).toEqual(outlineFirst.payload);
    expect(termEnv.payload).toEqual(termAfterOutline.payload);
  });

  it("超长平铺节无加粗、无链接、无句末标点时，paragraph_map 第 4 档词频兜底按需触发 ICU 词频并产出与预热后一致的线索", async () => {
    const noPunctDoc = `${TMP}lazy-wordclue-giant.md`;
    // 构造超 18KB 的单叶子节，每段纯空格分隔词且无任何句末标点/加粗/链接，必落入 wordClue 第 4 档
    const paras = Array.from({ length: 45 }, (_, i) => {
      const anchor = WORDS[i % WORDS.length];
      return (
        `${anchor} ${anchor} ${anchor} ` +
        Array.from({ length: 65 }, (__, j) => WORDS[(i + j) % WORDS.length]).join(" ")
      );
    });
    writeFileSync(noPunctDoc, `# 纯词长节\n\n${paras.join("\n\n")}\n`, "utf8");

    const absentCfg = join(TMP, "absent-wordclue-config.json");
    const rtColdSection = new Runtime({ configPath: absentCfg });
    const { client: coldClient } = await setup(rtColdSection);
    const coldSec = await section(coldClient, noPunctDoc, 1, { doc_version: "unverified" });
    expect(coldSec.error).toBeUndefined();

    const rtAfterOutline = new Runtime({ configPath: absentCfg });
    const { client: warmClient } = await setup(rtAfterOutline);
    const ov = await outline(warmClient, noPunctDoc);
    const warmSec = await section(warmClient, noPunctDoc, 1, { doc_version: ov.doc_version });
    expect(warmSec.error).toBeUndefined();

    // 无论是否先调过 outline，paragraph_map 词频兜底选出的线索逐字一致，且冷直读已将 wordTf 计入缓存权重
    const coldMap = (coldSec.payload as { paragraph_map?: unknown }).paragraph_map;
    const warmMap = (warmSec.payload as { paragraph_map?: unknown }).paragraph_map;
    expect(coldMap).toBeDefined();
    expect(coldMap).toEqual(warmMap);
    expect(rtColdSection.parseCache.weightBytes).toBe(rtAfterOutline.parseCache.weightBytes);
  });
});
