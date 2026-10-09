/**
 * 命中清单渲染单测（DESIGN M4 search §3，裁定 2 改判定形）。
 * 覆盖：锚点 run-length 分组（同节一次 / 节变化重印 / 折返重印）、PREAMBLE 与 chunk 无锚点、
 * 200 码位截断加 …、context=N 的前后文与去重、条数闸、字节闸（2026-10-04 P4 新口径：
 * 首单元同样过闸——锚点+命中行必保，上下文按离命中行从近到远在剩余预算内装）、空命中。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, type SearchHit } from "../../src/search/searchIndex.js";
import { formatHits, type HitFormatOptions } from "../../src/search/hitFormat.js";
import { LINE_TRUNC_MARK } from "../../src/pipeline/outlineRender.js";

const DOC = [
  "前言 lead paragraph", // 1
  "", // 2
  "# Alpha", // 3
  "alpha body install", // 4
  "## Beta", // 5
  "beta install install", // 6
  "tail of alpha", // 7
  "# Gamma", // 8
  "gamma body", // 9
].join("\n");

const idx = buildSearchIndex(indexSections(parseStructure(DOC)).roots, DOC, buildLineStarts(DOC));
const owner = (n: number) => idx.lineOwner.get(n)!;
const hit = (line: number, score: number, method: SearchHit["method"] = "exact"): SearchHit => ({
  line,
  docId: owner(line),
  score,
  method,
});

const OPTS: HitFormatOptions = { maxHits: 100, maxBytes: 40_960, context: 0, lineChars: 200, terms: [] };
const fmt = (hits: SearchHit[], opts: Partial<HitFormatOptions> = {}) => formatHits(hits, idx, { ...OPTS, ...opts });

describe("锚点 run-length 分组", () => {
  it("节变化时印锚点；PREAMBLE 命中无锚点", () => {
    const { text } = fmt([hit(6, 3), hit(4, 2), hit(9, 1.5), hit(1, 1)]);
    expect(text).toBe(
      [
        "## Beta {5-7}",
        "6 exact: beta install install",
        "# Alpha {3-7}",
        "4 exact: alpha body install",
        "# Gamma {8-9}",
        "9 exact: gamma body",
        "1 exact: 前言 lead paragraph",
      ].join("\n"),
    );
  });

  it("同节连续命中锚点只印一次", () => {
    const { text } = fmt([hit(5, 2), hit(6, 1)]);
    expect(text).toBe("## Beta {5-7}\n5 exact: ## Beta\n6 exact: beta install install");
  });

  it("按分数不相邻地折返同节时锚点重印（run-length 的代价，裁定在案）", () => {
    const { text } = fmt([hit(4, 3), hit(6, 2), hit(3, 1)]);
    const anchors = text.split("\n").filter((l) => l === "# Alpha {3-7}");
    expect(anchors).toHaveLength(2);
  });

  it("降级文档（chunk 桶）没有锚点，只有命中行", () => {
    const prose = "第一段 install 在这里。\n\n第二段继续 install。";
    const pi = buildSearchIndex(indexSections(parseStructure(prose)).roots, prose, buildLineStarts(prose));
    const hits: SearchHit[] = [
      { line: 1, docId: "chunk-1", score: 2, method: "exact" },
      { line: 3, docId: "chunk-1", score: 1, method: "exact" },
    ];
    const { text } = formatHits(hits, pi, OPTS);
    expect(text).toBe("1 exact: 第一段 install 在这里。\n3 exact: 第二段继续 install。");
  });

  it("method 标在每条命中上（fuzzy 层整层标注）", () => {
    const { text } = fmt([hit(6, 1, "fuzzy")]);
    expect(text).toContain("6 fuzzy: beta install install");
  });
});

describe("原文截断（紧凑配套①）", () => {
  it("超 lineChars 码位截断并加 …，CJK 按码位不按码元", () => {
    const longDoc = ["# A", "安".repeat(250)].join("\n");
    const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
    const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(hits, li, OPTS);
    expect(text).toBe(`# A {1-2}\n2 exact: ${"安".repeat(200)}…`);
  });
});

describe("命中行长行窗口聚焦（2026-10-10 真实反馈）", () => {
  // 命中点在 180 码位处、行总长 367 码位：旧行首截（200 码位）看不到命中词
  const longDoc = ["# A", `${"前".repeat(180)}关键词${"后".repeat(180)}`, "tail"].join("\n");
  const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
  const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];

  const payloadOf = (row: string): string => row.slice(row.indexOf(": ") + 2);

  it("命中点在窗内：窗口以词为中心取，前导 …+尾随 …，命中词可见", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["关键词"] });
    const row = text.split("\n").find((l) => l.startsWith("2 exact: "))!;
    const payload = payloadOf(row);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload.endsWith("…")).toBe(true);
    expect(payload).toContain("关键词");
    // 窗口宽 = 前导 … + lineChars 个码位 + 尾随 …
    expect(Array.from(payload).length).toBe(202);
  });

  it("命中点靠行首：起点不被截，无前导 …", () => {
    const headDoc = ["# A", `关键词${"中".repeat(300)}`].join("\n");
    const hi = buildSearchIndex(indexSections(parseStructure(headDoc)).roots, headDoc, buildLineStarts(headDoc));
    const h: SearchHit[] = [{ line: 2, docId: hi.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, hi, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("关键词")).toBe(true);
    expect(payload.endsWith("…")).toBe(true);
  });

  it("行不超限时不加任何标记，原文原样", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["关键词"], lineChars: 400 });
    expect(text.split("\n")[1]).toBe("2 exact: " + longDoc.split("\n")[1]);
  });

  it("词在行内无字面出现：退回行首截的旧行为", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["不存在的词"] });
    expect(text.split("\n")[1]).toBe(`2 exact: ${"前".repeat(180)}关键词${"后".repeat(17)}…`);
  });

  it("多词取最早的词定位；上下文行不受聚焦影响，维持行首取", () => {
    // 行 1 是命中行的前文上下文（长行、含后一个查询词）——聚焦只作用命中行
    const ctxDoc = ["# A", `${"x".repeat(300)}关键词`, `${"y".repeat(180)}另一词${"z".repeat(180)}`].join("\n");
    const ci = buildSearchIndex(indexSections(parseStructure(ctxDoc)).roots, ctxDoc, buildLineStarts(ctxDoc));
    const h: SearchHit[] = [{ line: 3, docId: ci.lineOwner.get(3)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ci, { ...OPTS, context: 1, terms: ["关键词", "另一词"] });
    const [ctxRow, hitRow] = text.split("\n").slice(1);
    expect(ctxRow).toBe(`2-${"x".repeat(200)}…`);
    const payload = payloadOf(hitRow);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload).toContain("另一词");
    expect(payload).not.toContain("关键词");
  });
});

describe("context=N（grep 的 :/- 惯例）", () => {
  it("命中行前后各 N 行以 行号-原文 给出", () => {
    const { text } = fmt([hit(6, 1)], { context: 1 });
    expect(text).toBe("## Beta {5-7}\n5-## Beta\n6 exact: beta install install\n7-tail of alpha");
  });

  it("本身就是命中的行不当上下文重复印", () => {
    const { text } = fmt([hit(4, 2), hit(6, 1)], { context: 2 });
    // 4 的后文 5/6 里 6 是命中行 → 只印 5；6 的前文 4（命中）与 5（已印）都不重复
    expect(text).toBe(
      [
        "# Alpha {3-7}",
        "2-",
        "3-# Alpha",
        "4 exact: alpha body install",
        "5-## Beta",
        "## Beta {5-7}",
        "6 exact: beta install install",
        "7-tail of alpha",
        "8-# Gamma",
      ].join("\n"),
    );
  });
});

describe("双闸（条数 + 字节，先到先停）", () => {
  const many = [hit(1, 9), hit(4, 8), hit(5, 7), hit(6, 6), hit(7, 5), hit(9, 4)];

  it("条数闸：maxHits 截断，totalHits 如实报出", () => {
    const r = fmt(many, { maxHits: 3 });
    expect(r.shownHits).toBe(3);
    expect(r.totalHits).toBe(6);
    expect(r.truncated).toBe(true);
  });

  it("字节闸：撞到即停，totalHits 不受闸影响", () => {
    const r = fmt(many, { maxBytes: 60 });
    expect(r.shownHits).toBeGreaterThan(0);
    expect(r.shownHits).toBeLessThan(6);
    expect(r.totalHits).toBe(6);
    expect(r.truncated).toBe(true);
  });

  it("首单元锚点+命中行必保（字节闸再小也不死锁），上下文按预算全裁（2026-10-04 P4 新口径）", () => {
    const r = fmt([hit(6, 1)], { maxBytes: 1, context: 2 });
    expect(r.shownHits).toBe(1);
    // 预算连必保件都不够时必保件照给（防死锁），但上下文一行都不许漏进来
    expect(r.text).toBe("## Beta {5-7}\n6 exact: beta install install");
  });

  it("相邻命中共享的上下文行只印一次（printed 去重，P4 审查补测）", () => {
    // 行 5 既是命中 4 的后文、又是命中 6 的前文：在命中 4 的单元印过后，命中 6 不得重复印
    const { text } = fmt([hit(4, 2), hit(6, 1)], { context: 1 });
    const occurrences = text.split("\n").filter((l) => l === "5-## Beta");
    expect(occurrences).toHaveLength(1);
  });

  it("未撞闸时 truncated 为假", () => {
    const r = fmt([hit(6, 1)]);
    expect(r.truncated).toBe(false);
  });
});

describe("空命中", () => {
  it("空清单 → 空文本、未截断（建议话术由调用方组）", () => {
    expect(fmt([])).toEqual({
      text: "",
      shownHits: 0,
      totalHits: 0,
      truncated: false,
      context: { requested: 0, lines: 0, trimmed: false },
    });
  });
});

describe("context 交付统计（2026-10-06 台账 P2-9）", () => {
  it("未被裁时：requested=请求值、lines=实印上下文行数、trimmed=false", () => {
    const r = fmt([hit(6, 1)], { context: 2 });
    expect(r.context.requested).toBe(2);
    expect(r.context.trimmed).toBe(false);
    // OPTS 文档行 5/6/7 附近各有内容可印，实印行数 > 0
    expect(r.context.lines).toBeGreaterThan(0);
  });

  it("预算裁减时：trimmed=true 且 lines 小于未被裁时的值", () => {
    const full = fmt([hit(6, 1)], { context: 3 });
    const cut = fmt([hit(6, 1)], { context: 3, maxBytes: 80 });
    expect(cut.context.trimmed).toBe(true);
    expect(cut.context.lines).toBeLessThan(full.context.lines);
  });
});

describe("2026-09-26 审查返修", () => {
  it("条数闸外的命中行不再被吞：可作为上下文印出", () => {
    // 命中 4 与 6，limit=1 只交付行 4；行 6 在 context=3 范围内，应以 `6-` 上下文行出现
    // （修复前 hitLines 用全量 hits 构建，闸外命中把自己的行从上下文里吞掉）
    const { text, shownHits } = fmt([hit(4, 3), hit(6, 2)], { maxHits: 1, context: 3 });
    expect(shownHits).toBe(1);
    expect(text).toContain("6-beta install install");
  });

  it("锚点标题与大纲同尺限长（超 2000 码位截断加后缀，锚点行与目录行逐字可比对）", () => {
    const longDoc = [`# ${"长".repeat(2100)}`, "body hit"].join("\n");
    const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
    const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
    const anchor = formatHits(hits, li, OPTS).text.split("\n")[0];
    expect(anchor).toContain(LINE_TRUNC_MARK);
    expect(anchor).toMatch(/ \{1-2\}$/);
    expect(Array.from(anchor).length).toBeLessThan(2100 + 100);
  });
});
