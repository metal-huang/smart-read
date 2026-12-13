/**
 * 批 B 集成测试（PRD AC-4 主项）：smart_read_search 走完整 MCP 链路的端到端验收。
 * 覆盖：中英关键词命中、grep 式命中行与锚点分组、200 字符截断、limit/context 入参、
 * 100 条闸与 total_hits 如实报出、fuzzy 兜底标 method、空命中建议不报错、
 * 降级文档无锚点、大纲行 tags、命中行号直接 section 下钻闭环。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import type { RequestMetric } from "../../src/metrics.js";
import { outlineEntries } from "../../tools/csv.js";
import { CONFIG } from "../../src/config.js";
import { forwardSlash } from "../helpers/paths.js";

/** 独占子目录：afterAll 整棵删 TMP，不能连带清走平级套件的临时目录 */
const TMP = fileURLToPath(new URL("../.tmp/search/", import.meta.url));
const SEARCH_DOC = `${TMP}search-doc.md`;
const MANY_HITS_DOC = `${TMP}many-hits.md`;
const PROSE_DOC = `${TMP}prose.md`;
/** 截断翻转带载体：pass1 文本 40868B 未触闸、+响应包装开销超 40960（旧两段回校在此交付 41046B 的实证构造） */
const LONG_DOC = `${TMP}long-lines.md`;
/** 3000 行单命中文档：context 钳制上限的载体 */
const CLAMP_DOC = `${TMP}clamp-doc.md`;
/** 宽行 + context=50 的顶闸载体：旧口径首单元 ≈59 KB 顶穿 40 KB（P4 修复的复现语料） */
const WIDE_CTX_DOC = `${TMP}wide-ctx.md`;
/** frontmatter + 正文都含查询词：PREAMBLE 命中 hint 的载体 */
const FM_DOC = `${TMP}frontmatter.md`;
/** 查询词只出现在 frontmatter：全 PREAMBLE 命中的载体 */
const FM_ONLY_DOC = `${TMP}frontmatter-only.md`;
/** 1500 个二层节：大纲整响应超 40 KB 主闸（撞闸遥测的载体） */
const OUTLINE_BIG = `${TMP}outline-big.md`;
/** 短直接内容 + 巨子树：P1-1 hint 发射口径（直接内容 vs 子树）的载体 */
const CONTAINER_DOC = `${TMP}container-giant-child.md`;
/** 目录/search 锚点长标题的条件性截断说明载体 */
const LONG_ANCHOR_DOC = `${TMP}long-anchor.md`;
const writeLongAnchorDoc = (): void => {
  const title = `超长锚点标题${"锚".repeat(CONFIG.outlineLineMaxChars)}`;
  writeFileSync(LONG_ANCHOR_DOC, [`## ${title}`, "", "独有锚点词在正文里。", ""].join("\n"), "utf8");
};

/** 超 200 字符的长行（200 码位截断的用例载体）："令牌桶" + 240 字填充 = 243 码位 */
const LONG_LINE = `令牌桶${"填充文字".repeat(60)}`;

async function setup(rt?: Runtime) {
  // 默认给一个不存在的配置文件路径：用例绝不能受开发者本人的 ~/.smartread/config.json 影响
  const server = createSmartReadServer(rt ?? new Runtime({ configPath: join(TMP, "absent-config.json") }));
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
const search = (client: Client, query: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_search", { query, ...extra });

interface SearchPayload {
  query: string;
  total_hits: number;
  shown_hits: number;
  truncated: boolean;
  results: string;
  /** 2026-10-06 台账 P2-9：context 裁减的机器可读信号（恒定回带） */
  context_delivered: { requested: number; lines: number; trimmed: boolean };
}

const searchPayload = (e: Envelope): SearchPayload => e.payload as SearchPayload;

/** 命中行 `行号 方式: 原文` / 上下文行 `行号-原文` / 锚点行 `## 标题 {起-止}` 的三类读者 */
const HIT_ROW = /^(\d+) (exact|partial|fuzzy): (.*)$/;
const CONTEXT_ROW = /^\d+-/;
const ANCHOR_ROW = /^## .+ \{\d+-\d+\}$/;

const hitRows = (results: string) =>
  results
    .split("\n")
    .map((l) => HIT_ROW.exec(l))
    .filter((m) => m !== null);

/** 按标题片段定位一节——测试手里能有的东西，与 Agent 手里的一样多：只有目录文本 */
const byTitle = (entries: readonly OutlineEntry[], needle: string): OutlineEntry => {
  const hit = entries.find((e) => e.title.includes(needle));
  if (!hit) throw new Error(`目录里没有含「${needle}」的标题行`);
  return hit;
};

describe("smart_read_search 条件性标题截断说明", () => {
  it("目录/search 锚点标题超 2000 码位时分别给出截断说明，短标题均不多发", async () => {
    const { client } = await setup();
    const longOutline = await outline(client, LONG_ANCHOR_DOC);
    expect(
      outlineEntries((longOutline.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure)[0].title,
    ).toContain(`...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`);
    expect(
      longOutline.notices?.some(
        (n) => n.includes("outline title was truncated") && n.includes(`${CONFIG.outlineLineMaxChars} code points`),
      ),
    ).toBe(true);

    const longSearch = await search(client, "独有锚点词", { path: LONG_ANCHOR_DOC });
    expect(searchPayload(longSearch).results).toContain(
      `...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`,
    );
    expect(
      longSearch.notices?.some(
        (n) =>
          n.includes("search section anchor title was truncated") &&
          n.includes(`${CONFIG.outlineLineMaxChars} code points`),
      ),
    ).toBe(true);

    const shortOutline = await outline(client, SEARCH_DOC);
    expect(shortOutline.notices?.some((n) => n.includes("title was truncated")) ?? false).toBe(false);
    const shortSearch = await search(client, "install", { path: SEARCH_DOC });
    expect(shortSearch.notices?.some((n) => n.includes("title was truncated")) ?? false).toBe(false);
  });
});

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 行号布局（下钻闭环与锚点断言依赖它，改动内容时同步数行）：
  //  1 # 部署指南 / 3 ## 安装（4-7 内容）/ 9 ## 配置（10-11 限流、令牌桶）/ 13 ## 附录（15 长行）
  writeFileSync(
    SEARCH_DOC,
    [
      "# 部署指南",
      "",
      "## 安装",
      "先确认 Node 版本不低于 20。",
      "使用 npm install 安装全部依赖。",
      "install 完成后执行 npm run build 构建产物。",
      "构建输出在 dist 目录。",
      "",
      "## 配置",
      "配置文件 config.json 控制限流参数。",
      "限流采用令牌桶算法，burst 上限可配。",
      "",
      "## 附录",
      "",
      LONG_LINE,
    ].join("\n"),
    "utf8",
  );
  // 120 次同一关键词：100 条闸的用例载体（120 > searchMaxHits）
  writeFileSync(
    MANY_HITS_DOC,
    ["# 演习记录", "", ...Array.from({ length: 120 }, (_, i) => `第${i + 1}次洪水演习，水位正常。`)].join("\n"),
    "utf8",
  );
  // 无标题散文：降级模式"可搜索但无锚点"的用例载体
  writeFileSync(
    PROSE_DOC,
    ["蒲公英的种子随风散落到各处。", "", "巷口的老槐树每年春天发芽。", "", "蒲公英又被称作婆婆丁，随处可见。"].join(
      "\n",
    ),
    "utf8",
  );
  // 66 节 × 194 填充：pass1 文本 40868B 未触闸、+响应包装开销超 40960 的翻转带（实测定位，勿调参）
  writeFileSync(
    LONG_DOC,
    Array.from({ length: 66 }, (_, i) => `## 第${i + 1}节\n洪水${"演".repeat(194)}`).join("\n\n"),
    "utf8",
  );
  // 3000 行、第 1500 行唯一命中：context=1000 在修复前会印出 2001 行上下文
  writeFileSync(
    CLAMP_DOC,
    Array.from({ length: 3000 }, (_, i) => (i === 1499 ? "第1500行藏着钳制关键词" : `填充行 ${i + 1}`)).join("\n"),
    "utf8",
  );
  // 150 行 ×193 码位宽行、第 75 行唯一命中：context=50 时首单元 101 行 ≈59 KB（旧口径照发且 truncated=false）
  writeFileSync(
    WIDE_CTX_DOC,
    [
      "# 大节",
      ...Array.from({ length: 149 }, (_, i) =>
        i + 2 === 75 ? `第75行藏着独特词${"填".repeat(184)}` : `第${i + 2}行${"填".repeat(188)}`,
      ),
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    FM_DOC,
    ["---", "title: 样例", "zqxy: 甲乙丙", "---", "", "# 正文", "", "这里也出现甲乙丙一词。"].join("\n"),
    "utf8",
  );
  writeFileSync(FM_ONLY_DOC, ["---", "zqxy: 独有词", "---", "", "# 正文", "", "正文内容。"].join("\n"), "utf8");
  writeFileSync(
    OUTLINE_BIG,
    ["# 总纲", ...Array.from({ length: 1500 }, (_, i) => `## 节${i + 1}\n正文内容${i + 1}`)].join("\n\n"),
    "utf8",
  );
  // 行号布局（P1-1 断言依赖，改动时同步数行）：
  //  1 # 容器节 / 3 短引言藏着容器词（属主=容器节，直接内容 ≈25 字节）/ 5 ## 巨子节 / 6-65 填充（第 35 行藏「深藏的巨节词」，子树 > 18 KB）
  // 旧口径按子树判发射 ⇒ 命中第 3 行时 hint 误带 start_from_line（跟它走反而截头丢标题行）
  writeFileSync(
    CONTAINER_DOC,
    [
      "# 容器节",
      "",
      "短引言藏着容器词。",
      "",
      "## 巨子节",
      ...Array.from({ length: 60 }, (_, i) =>
        i === 29 ? `深藏的巨节词在第35行${"垫字".repeat(55)}` : `填充内容${i}号行${"垫字".repeat(55)}`,
      ),
    ].join("\n"),
    "utf8",
  );
  writeLongAnchorDoc();
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("smart_read_search 端到端（AC-4）", () => {
  it("中英关键词均能命中，一行一条 `行号 方式: 原文`，默认不带前后文", async () => {
    const { client } = await setup();
    // 英文关键词：命中行 5/6（同一节，锚点只在节变化处印一次）
    const enEnvelope = await search(client, "install", { path: SEARCH_DOC });
    const en = searchPayload(enEnvelope);
    expect(enEnvelope.notices?.some((n) => n.includes("Search method:")) ?? false).toBe(false);
    expect(en.total_hits).toBe(2);
    expect(en.shown_hits).toBe(2);
    expect(en.truncated).toBe(false);
    const enLines = en.results.split("\n");
    expect(enLines[0]).toMatch(ANCHOR_ROW);
    expect(enLines[0]).toContain("## 安装");
    expect(hitRows(en.results).map((m) => Number(m[1]))).toEqual([5, 6]);
    expect(en.results).toContain("5 exact: 使用 npm install 安装全部依赖。");
    // 默认 context=0：没有任何 `行号-原文` 上下文行
    expect(enLines.some((l) => CONTEXT_ROW.test(l))).toBe(false);

    // 中文关键词：跨两节各一命中，锚点在节变化处各印一行（run-length 分组）
    const zhEnvelope = await search(client, "令牌桶", { path: SEARCH_DOC });
    const zh = searchPayload(zhEnvelope);
    expect(zh.total_hits).toBe(2);
    expect(hitRows(zh.results).map((m) => Number(m[1]))).toEqual([11, 15]);
    const anchors = zh.results.split("\n").filter((l) => ANCHOR_ROW.test(l));
    expect(anchors).toHaveLength(2);
    expect(anchors[0]).toContain("## 配置");
    expect(anchors[1]).toContain("## 附录");
    // 超长命中行出现聚焦省略标记时才解释呈现，普通短行不多发
    expect(zh.results).toContain("…");
    expect(zhEnvelope.notices?.some((n) => n.includes("Search line presentation"))).toBe(true);
    const shortOnly = await search(client, "install", { path: SEARCH_DOC });
    expect(searchPayload(shortOnly).results).not.toContain("…");
    expect(shortOnly.notices?.some((n) => n.includes("Search line presentation")) ?? false).toBe(false);

    // 锚点与 section 定位凭据同一形状：标题 + {起-止}，与大纲条目对得上
    const ov = await outline(client, SEARCH_DOC);
    const entries = outlineEntries((ov.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure);
    const cfg = byTitle(entries, "配置");
    expect(anchors[0]).toBe(`${cfg.title} {${cfg.line_range[0]}-${cfg.line_range[1]}}`);
  });

  it("命中行原文超 200 字符截断加 …", async () => {
    const { client } = await setup();
    const p = searchPayload(await search(client, "令牌桶", { path: SEARCH_DOC }));
    const long = hitRows(p.results).find((m) => Number(m[1]) === 15);
    expect(long).toBeDefined();
    expect(long![3].endsWith("…")).toBe(true);
    // v2.1 切口规则统一：行级 200 为软起点，切口吸附外扩可越过，命中行恒 ≤330 码位
    expect(Array.from(long![3]).length).toBeLessThanOrEqual(330);
    expect(long![3].startsWith("令牌桶")).toBe(true);
  });

  it("limit 往下调闸；context=N 按 grep 惯例给前后行，命中行不重复当上下文", async () => {
    const { client } = await setup();
    const limEnvelope = await search(client, "令牌桶", { path: SEARCH_DOC, limit: 1 });
    const lim = searchPayload(limEnvelope);
    expect(lim.shown_hits).toBe(1);
    expect(lim.total_hits).toBe(2);
    expect(lim.truncated).toBe(true);
    // 闸型分叉（2026-10-10 对抗审查黄项）：用户自设 limit 的条数闸，指引「调高 limit」才对症
    expect(limEnvelope.notices).toHaveLength(1);
    expect(limEnvelope.notices?.some((n) => n.includes("Search line presentation")) ?? false).toBe(false);
    const limitNotice = limEnvelope.notices!.find((n) => n.includes("Found 2 hits"))!;
    expect(limitNotice).toContain("Found 2 hits");
    expect(limitNotice).toContain("limit=1 returned only the first 1");
    expect(limitNotice).toContain("Raise limit");

    const ctx = searchPayload(await search(client, "install", { path: SEARCH_DOC, context: 1 }));
    const ctxLines = ctx.results.split("\n");
    // 命中 5 的前一行、命中 6 的后一行按 `行号-原文` 给出；行 5 本身是命中，不当 6 的前文重复印
    expect(ctxLines).toContain("4-先确认 Node 版本不低于 20。");
    expect(ctxLines).toContain("7-构建输出在 dist 目录。");
    expect(ctxLines.filter((l) => l.startsWith("5")).length).toBe(1);
    expect(hitRows(ctx.results)).toHaveLength(2);
  });

  it("省略 limit 时默认只返回 20 条，并提示可调高 limit 至 100", async () => {
    const { client } = await setup();
    const envelope = await search(client, "洪水", { path: MANY_HITS_DOC });
    const p = searchPayload(envelope);
    expect(p.total_hits).toBe(120);
    expect(p.shown_hits).toBe(20);
    expect(p.truncated).toBe(true);
    expect(envelope.notices?.[0]).toContain("limit=20 returned only the first 20");
    expect(envelope.notices?.[0]).toContain("Raise limit (maximum 100)");
  });

  it("超 100 条：limit 钳到固定上限，total_hits 如实报出，截断带提示", async () => {
    const { client } = await setup();
    const envelope = await search(client, "洪水", { path: MANY_HITS_DOC, limit: 200 });
    const p = searchPayload(envelope);
    expect(p.total_hits).toBe(120);
    expect(p.shown_hits).toBe(100);
    expect(p.truncated).toBe(true);
    expect(envelope.notices).toHaveLength(1);
    // 截断提示（2026-10-09 起带事实；现印英文）：报命中总数与显示数的事实 + 对症指引，钉数字不钉整句
    expect(envelope.notices![0]).toContain("Found 120 hits");
    expect(envelope.notices![0]).toContain("only the first 100 were returned");
    expect(envelope.notices![0]).toContain("limit");
    // limit 被钳满的场景：不再建议「调高 limit」（那要落空），只指收紧查询
    expect(envelope.notices![0]).toContain("maximum (100)");
    // 截断时给"换个更准的词"的指引；命中行号单调升（同节同分按行号排）
    expect(envelope.next_actions_hint).toContain(
      `smart_read_search(query='<keywords_or_question>', path=${JSON.stringify(forwardSlash(MANY_HITS_DOC))})`,
    );
    const lines = hitRows(p.results).map((m) => Number(m[1]));
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
  });

  it("多词查询含部分词命中时标 partial 并解释命中方式", async () => {
    const { client } = await setup();
    const envelope = await search(client, "install zebra", { path: SEARCH_DOC });
    const p = searchPayload(envelope);
    expect(hitRows(p.results).some((m) => m[2] === "partial")).toBe(true);
    expect(envelope.notices?.some((n) => n.includes("Search method:"))).toBe(true);
  });

  it("英文拼写变体经模糊层命中，整层标 fuzzy 不混合（CJK 词自裁定②起不扩展）", async () => {
    const { client } = await setup();
    // "instal" 与索引词 "install" 编辑距离 1；BM25 层全文档零命中才触发兜底
    const envelope = await search(client, "instal", { path: SEARCH_DOC });
    const p = searchPayload(envelope);
    expect(
      envelope.notices?.some(
        (n) =>
          n.includes("Search method:") &&
          n.includes("exact means the line contains every query term") &&
          n.includes("partial means only some terms matched") &&
          n.includes("fuzzy means an English spelling variant matched") &&
          n.includes("CJK terms do not receive fuzzy expansion"),
      ),
    ).toBe(true);
    expect(p.total_hits).toBe(2);
    const rows = hitRows(p.results);
    expect(rows.length).toBe(p.shown_hits);
    expect(rows.every((m) => m[2] === "fuzzy")).toBe(true);
    expect(rows.map((m) => Number(m[1]))).toEqual([5, 6]);
    // 裁定②：CJK 词的编辑距离邻域是"另一个词"不是拼写变体——"限琉"给诚实的空
    expect(searchPayload(await search(client, "限琉", { path: SEARCH_DOC })).total_hits).toBe(0);
  });

  it("无命中：空清单 + 建议，不报错", async () => {
    const { client } = await setup();
    // 单字且文档中不存在：BM25 零命中，词长 <2 fuzzy 不扩展，走空命中路径
    const envelope = await search(client, "铯", { path: SEARCH_DOC });
    const p = searchPayload(envelope);
    expect(envelope.structure_level).toBe("full");
    expect(p.total_hits).toBe(0);
    expect(p.shown_hits).toBe(0);
    expect(p.truncated).toBe(false);
    expect(p.results).toBe("");
    expect(envelope.notices?.some((n) => n.includes("No hits"))).toBe(true);
    expect(envelope.next_actions_hint?.some((h) => h.startsWith("smart_read_outline("))).toBe(true);
  });

  it("降级（无标题）文档：可搜索、给命中行，但不硬凑锚点", async () => {
    const { client } = await setup();
    const envelope = await search(client, "蒲公英", { path: PROSE_DOC });
    const p = searchPayload(envelope);
    expect(envelope.structure_level).toBe("paragraphs");
    expect(p.total_hits).toBe(2);
    expect(hitRows(p.results).map((m) => Number(m[1]))).toEqual([1, 5]);
    expect(p.results.split("\n").some((l) => ANCHOR_ROW.test(l))).toBe(false);
  });
});

describe("smart_read_search 定位与 tags（AC-4）", () => {
  it("大纲行尾注后追加 tags（top 5 / 每个 ≤20 字符）", async () => {
    const { client } = await setup();
    const ov = await outline(client, SEARCH_DOC);
    const entries = outlineEntries((ov.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure);
    const install = byTitle(entries, "安装");
    expect(install.tags).toContain("install");
    for (const e of entries) {
      expect(e.tags.length).toBeLessThanOrEqual(5);
      for (const t of e.tags) expect(Array.from(t).length).toBeLessThanOrEqual(20);
    }
  });

  it("命中行号直接 smart_read_section(line) 下钻闭环，hint 指到首个命中", async () => {
    const { client } = await setup();
    const envelope = await search(client, "令牌桶", { path: SEARCH_DOC });
    const p = searchPayload(envelope);
    const firstHitLine = Number(hitRows(p.results)[0][1]);
    expect(envelope.next_actions_hint).toContain(
      `smart_read_section(section_line=${firstHitLine}, path=${JSON.stringify(forwardSlash(SEARCH_DOC))}, doc_version=${JSON.stringify(envelope.doc_version)})`,
    );
    const rs = await call(client, "smart_read_section", {
      section_line: firstHitLine,
      path: SEARCH_DOC,
      doc_version: envelope.doc_version,
    });
    expect(rs.structure_level).toBe("full");
    expect((rs.payload as { content: string }).content).toContain("令牌桶");
  });
});

describe("2026-09-26 五路对抗审查返修回归", () => {
  async function assertPreambleDrilldown(client: Client, onlyPreamble: boolean): Promise<void> {
    const path = onlyPreamble ? FM_ONLY_DOC : FM_DOC;
    const query = onlyPreamble ? "独有词" : "甲乙丙";
    const hitLine = onlyPreamble ? 2 : 3;
    const envelope = await search(client, query, { path });
    const p = searchPayload(envelope);
    expect(p.total_hits).toBe(onlyPreamble ? 1 : 2);
    if (!onlyPreamble) {
      // frontmatter 命中（行 3）现印区域标签行，其后才是命中行本身（DESIGN 20261116）
      expect(p.results.split("\n")[0]).toBe("[frontmatter]");
      expect(p.results).toContain("3 exact: zqxy: 甲乙丙");
      expect(p.results).toContain("# 正文 {6-8}");
    } else {
      expect(envelope.next_actions_hint?.some((h) => h.startsWith("smart_read_outline("))).toBe(false);
    }
    expect(envelope.next_actions_hint).toContain(
      `smart_read_section(section_line=${hitLine}, path=${JSON.stringify(forwardSlash(path))}, doc_version=${JSON.stringify(envelope.doc_version)})`,
    );
    const rs = await call(client, "smart_read_section", {
      section_line: hitLine,
      path,
      doc_version: envelope.doc_version,
    });
    expect(rs.structure_level).toBe("full");
    // 2026-11-27：section_id 已从 wire 移除；"不是章节"由 section_path 为 null 承担
    const rp = rs.payload as { content: string; line_range: [number, number]; section_path: string | null };
    expect(rp.content).toContain(query);
    if (!onlyPreamble) {
      expect(Object.hasOwn(rp, "section_id")).toBe(false);
      expect(rp.section_path).toBeNull();
      expect(rp.line_range).toEqual([1, 5]);
    }
  }

  it("context 钳到 50：无上限时巨型 context 能把 40 KB 整响应闸击穿（三路审查独立命中）", async () => {
    const { client } = await setup();
    const envelope = await search(client, "钳制关键词", { path: CLAMP_DOC, context: 1000 });
    const p = searchPayload(envelope);
    expect(p.shown_hits).toBe(1);
    // 钳在 50：行 1450 在窗内、行 1551 在窗外；修复前会印出 2001 行上下文
    expect(p.results).toContain("1450-填充行 1450");
    expect(p.results).toContain("1550-填充行 1550");
    expect(p.results).not.toContain("1551-");
    expect(Buffer.byteLength(JSON.stringify(envelope), "utf8")).toBeLessThanOrEqual(40960);
  });

  it("截断翻转带的迭代回校：pass1 未截断但响应包装超闸时，最终响应仍 ≤40 KB", async () => {
    const { client } = await setup();
    const envelope = await search(client, "洪水", { path: LONG_DOC });
    const p = searchPayload(envelope);
    expect(p.total_hits).toBe(66);
    expect(p.truncated).toBe(true); // 翻转后如实报截断
    expect(p.shown_hits).toBeLessThan(66);
    // 回归钉：旧两段回校在本构造下交付 41046B（hint/notice 翻转增量未进 reserve）
    expect(Buffer.byteLength(JSON.stringify(envelope), "utf8")).toBeLessThanOrEqual(40960);
  });

  it("文头零散行命中的 hint 直指首个命中并可下钻：section 直读该区域原文（2026-09-27 裁定①改写）", async () => {
    const { client } = await setup();
    await assertPreambleDrilldown(client, false);
  });

  it("命中全在首标题前散行：hint 同样指 section 直读（裁定①拆掉了大纲入口岔路）", async () => {
    const { client } = await setup();
    await assertPreambleDrilldown(client, true);
  });

  it("query 超 1000 字符 → -32602 用法错误（query 逐字回带，不设限能顶穿 40 KB 承诺）", async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read_search", arguments: { query: "装".repeat(1001), path: SEARCH_DOC } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("query");
  });

  it("query 上限按码位计：1000 个 astral 字符（2000 个 UTF-16 码元）放行、1001 个拒收（2026-10-06 台账 P2-8）", async () => {
    const { client } = await setup();
    const ok = await search(client, "😀".repeat(1000), { path: SEARCH_DOC });
    expect(ok.error ?? "").not.toContain("-32602");
    const err = await client
      .callTool({ name: "smart_read_search", arguments: { query: "😀".repeat(1001), path: SEARCH_DOC } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
  });

  it("撞闸响应遥测只记一条且 truncated 如实（search 双记 + outline 恒 false 的存量缺口）", async () => {
    // 遥测 sink 按 Runtime 实例持有（2026-10-06 缺陷 2b）：注入 capture sink 即“开遥测”
    const records: RequestMetric[] = [];
    const { client } = await setup(
      new Runtime({
        configPath: join(TMP, "absent-config.json"),
        metricsSink: { record: (m) => records.push(m) },
      }),
    );
    const env = await search(client, "洪水", { path: LONG_DOC });
    const searchRecords = records.filter((r) => r.tool === "smart_read_search");
    expect(searchRecords).toHaveLength(1); // 修复前回校路径记两条，第一条还带被丢弃响应包装的值
    expect(searchRecords[0].truncated).toBe(true);
    expect(searchRecords[0].response_bytes).toBe(env.payload_bytes);

    records.length = 0;
    const ov = await outline(client, OUTLINE_BIG);
    expect((ov.payload as { structure: { truncated: boolean } }).structure.truncated).toBe(true);
    const outlineRecords = records.filter((r) => r.tool === "smart_read_outline");
    expect(outlineRecords).toHaveLength(1);
    expect(outlineRecords[0].truncated).toBe(true); // 存量缺口：outline 此前从不传 truncated
  });
});

describe("smart_read_search 空查询措辞（2026-09-27 裁定②）", () => {
  it("零词与纯 CJK 查询都不谎称「已尝试拼写变体兜底」", async () => {
    const { client } = await setup();
    const punct = await search(client, "！！！", { path: SEARCH_DOC });
    expect(punct.notices?.some((n) => n.includes("no searchable terms"))).toBe(true);
    expect(punct.notices?.some((n) => n.includes("spelling variants"))).toBe(false);
    // 裁定②：CJK 词不进 fuzzy——兜底没跑过就是没跑过，措辞不许说谎
    const absent = await search(client, "铯", { path: SEARCH_DOC });
    expect(absent.notices?.some((n) => n.includes("No hits"))).toBe(true);
    expect(absent.notices?.some((n) => n.includes("spelling variants"))).toBe(false);
    // ASCII 词的兜底真的跑过，才说"已试过"
    const en = await search(client, "zebrq", { path: SEARCH_DOC });
    expect(en.notices?.some((n) => n.includes("spelling variants were already tried"))).toBe(true);
  });
});

describe("P4：search 40 KB 闸与巨节中点入场（2026-10-04）", () => {
  it("context=50 + 宽行的首单元不再顶穿 40 KB：上下文被裁但命中行与锚点完整，整次响应 ≤40 KB", async () => {
    const { client } = await setup();
    const result = await client.callTool({
      name: "smart_read_search",
      arguments: { query: "独特词", path: WIDE_CTX_DOC, context: 50 },
    });
    const raw = (result.content as Array<{ type: string; text: string }>)[0].text;
    // 整次响应（含响应包装与 hint）必须 ≤ 40 KB 主闸——旧口径这里交付 ≈59 KB
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(40960);
    const p = searchPayload(JSON.parse(raw) as Envelope);
    expect(p.total_hits).toBe(1);
    expect(p.shown_hits).toBe(1);
    const lines = p.results.split("\n");
    // 命中行与锚点必须完整保住
    // 锚点行（本 fixture 是一级标题，ANCHOR_ROW 只认二级，故就地匹配）
    expect(lines[0]).toMatch(/^#+ .+ \{\d+-\d+\}$/);
    expect(lines[0]).toContain("# 大节 {1-150}");
    const hits = hitRows(p.results);
    expect(hits).toHaveLength(1);
    expect(hits[0][1]).toBe("75");
    expect(hits[0][3]).toContain("独特词");
    // 上下文被预算裁过：101 行单元只剩预算装得下的部分，且没裁光
    const ctxRows = lines.filter((l) => CONTEXT_ROW.test(l));
    expect(ctxRows.length).toBeGreaterThan(0);
    expect(ctxRows.length).toBeLessThan(100);
    // 保住的上下文是离命中行最近的那批（从外向内裁）：紧贴 75 的行必须在
    expect(p.results).toContain("74-");
    expect(p.results).toContain("76-");
  });

  it("search 下钻 hint 条件发射 start_from_line：属主节超一跳预算才带（P4 规矩⑥）", async () => {
    const { client } = await setup();
    const giant = await search(client, "独特词", { path: WIDE_CTX_DOC });
    const drillGiant = (giant.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("))!;
    expect(drillGiant).toContain("section_line=75");
    expect(drillGiant).toContain("start_from_line=75");
    // 小节照旧整节给，不带 start_from_line
    const small = await search(client, "令牌桶", { path: SEARCH_DOC });
    const drillSmall = (small.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("))!;
    expect(drillSmall).not.toContain("start_from_line");
  });
});

describe("四路台账 P1 批（2026-10-06）：hint 直接内容口径 + 双重量 + context 裁减信号", () => {
  const section = async (client: Client, path: string, args: Record<string, unknown>): Promise<Envelope> => {
    const ov = await outline(client, path);
    return call(client, "smart_read_section", { path, doc_version: ov.doc_version, ...args });
  };

  it("P1-1：hint 发射判定改直接内容口径——短直接内容+巨子树的属主节不再过发射 sfl", async () => {
    const { client } = await setup();
    // 命中在容器节的短直接内容里：按子树规模（超一跳预算，E1 起字节口径）过发射，跟 hint 走 sfl 会截头丢标题行
    const shallow = await search(client, "容器词", { path: CONTAINER_DOC });
    const drillShallow = (shallow.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("))!;
    expect(drillShallow).not.toContain("start_from_line");
    // 对照：命中在巨子节本体（直接内容自身超预算），sfl 照常发射——中点入场能力不退化
    const deep = await search(client, "深藏的巨节词", { path: CONTAINER_DOC });
    const drillDeep = (deep.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("))!;
    expect(drillDeep).toContain("section_line=35");
    expect(drillDeep).toContain("start_from_line=35");
  });

  it("P1-1：section 响应回带双重量——direct_bytes 自身直接内容、subtree_bytes 整棵子树", async () => {
    const { client } = await setup();
    const env = await section(client, CONTAINER_DOC, { section_line: 1 });
    const p = env.payload as {
      direct_bytes: number;
      subtree_bytes: number;
      content_bytes: number;
      truncated: boolean;
    };
    // 纯容器分布：自身直接内容远低于一跳预算，整棵子树远超预算
    expect(p.direct_bytes).toBeLessThan(200);
    expect(p.subtree_bytes).toBeGreaterThan(CONFIG.sectionByteBudget);
    expect(p.subtree_bytes).toBeGreaterThan(p.direct_bytes);
    // 叶子节：两重量相等；未截断整节交付时 content_bytes 与 direct_bytes 同尺同值
    const leaf = await section(client, SEARCH_DOC, { section_line: 13 }); // ## 附录
    const lp = leaf.payload as { direct_bytes: number; subtree_bytes: number; content_bytes: number };
    expect(lp.direct_bytes).toBe(lp.subtree_bytes);
    expect(lp.content_bytes).toBe(lp.direct_bytes);
  });

  it("P2-9：context 被预算裁减时双通道——context_delivered 字段（机器可读）+ notices 人话", async () => {
    const { client } = await setup();
    const env = await search(client, "独特词", { path: WIDE_CTX_DOC, context: 50 });
    const p = searchPayload(env);
    expect(p.context_delivered.requested).toBe(50);
    expect(p.context_delivered.trimmed).toBe(true);
    // 字段值与 results 实印一致（机器可读值不许是另一套账）
    const ctxRows = p.results.split("\n").filter((l) => CONTEXT_ROW.test(l));
    expect(p.context_delivered.lines).toBe(ctxRows.length);
    expect(ctxRows.length).toBeGreaterThan(0);
    expect(ctxRows.length).toBeLessThan(100);
    // notices 同时给人话：为什么被裁（预算闸）+ 怎么办（section 精读）
    const notice = (env.notices ?? []).find((n) => n.includes("Context lines requested"));
    expect(notice).toBeDefined();
    expect(notice).toContain("smart_read_section");
  });

  it("P2-9：未被裁时字段照常回带（口径一致），trimmed=false 且 lines 与实印一致", async () => {
    const { client } = await setup();
    const env = await search(client, "令牌桶", { path: SEARCH_DOC, context: 2 });
    const p = searchPayload(env);
    expect(p.context_delivered.requested).toBe(2);
    expect(p.context_delivered.trimmed).toBe(false);
    const ctxRows = p.results.split("\n").filter((l) => CONTEXT_ROW.test(l));
    expect(p.context_delivered.lines).toBe(ctxRows.length);
    expect(ctxRows.length).toBeGreaterThan(0);
    expect(env.notices?.some((n) => n.includes("Context lines requested")) ?? false).toBe(false);
    // 默认 context=0：requested/lines 皆 0、trimmed=false（字段不缺席）
    const bare = searchPayload(await search(client, "令牌桶", { path: SEARCH_DOC }));
    expect(bare.context_delivered).toEqual({ requested: 0, lines: 0, trimmed: false });
  });
});
