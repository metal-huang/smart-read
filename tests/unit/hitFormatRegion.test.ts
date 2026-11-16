/**
 * search 命中行区域归属标注单测（DESIGN 20261116_search命中区域标注 §三/§六）。
 *
 * 只给「无章节归属」的命中加区域标签行：命中行落在 frontmatter 块内 → `[frontmatter]`；
 * 落在首个标题之前、frontmatter 之外 → `[preamble]`。章节内命中沿用现有锚点行，不印 `[section]`。
 * 命中行本身 `行号 方式: 原文` 格式一字不改；同一区域连续命中只印一次标签，区域切换再印。
 *
 * 本文件先于实现编写：实现前 formatHits 不认 frontmatterRange，所有标签断言应为红（证明当前无标签）。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, type SearchHit } from "../../src/search/searchIndex.js";
import { formatHits, type HitFormatOptions } from "../../src/search/hitFormat.js";

/** frontmatter(1-4) + 前置散行(5) + 两个章节 */
const DOC_MAIN = [
  "---", // 1
  "title: 样例", // 2
  "zqxy: 目标词在frontmatter里", // 3
  "---", // 4
  "intro 目标词 在正文前散行。", // 5
  "", // 6
  "# 第一节", // 7
  "正文里也有目标词。", // 8
  "", // 9
  "## 第二节", // 10
  "第二节再提目标词。", // 11
].join("\n");

function build(doc: string) {
  const parsed = parseStructure(doc);
  const indexed = indexSections(parsed);
  const idx = buildSearchIndex(indexed.roots, doc, buildLineStarts(doc));
  return { parsed, idx };
}

const OPTS: HitFormatOptions = { maxHits: 100, maxBytes: 40_960, context: 0, lineChars: 200, terms: [] };

function fmtMain(hits: SearchHit[]) {
  const { parsed, idx } = build(DOC_MAIN);
  return formatHits(hits, idx, { ...OPTS, frontmatterRange: parsed.frontmatterRange });
}

const ownerIn = (idx: ReturnType<typeof build>["idx"], line: number) => idx.lineOwner.get(line)!;
const hit = (idx: ReturnType<typeof build>["idx"], line: number, score: number): SearchHit => ({
  line,
  docId: ownerIn(idx, line),
  score,
  method: "exact",
});

describe("解析产物记录 frontmatter 行区间（内部字段）", () => {
  it("有 frontmatter 文档：frontmatterRange 覆盖含围栏的整块（1-4）", () => {
    expect(build(DOC_MAIN).parsed.frontmatterRange).toEqual({ startLine: 1, endLine: 4 });
  });

  it("无 frontmatter 文档：frontmatterRange 为 undefined", () => {
    expect(build(["前言", "", "# 标题", "正文"].join("\n")).parsed.frontmatterRange).toBeUndefined();
  });
});

describe("区域标签行", () => {
  it("frontmatter 命中：其前印 [frontmatter]，命中行格式一字不改", () => {
    const { idx } = build(DOC_MAIN);
    const { text } = fmtMain([hit(idx, 3, 5)]);
    expect(text).toBe("[frontmatter]\n3 exact: zqxy: 目标词在frontmatter里");
    // 命中行 `行号 方式: 原文` 仍原样可照抄
    const hitRow = text.split("\n")[1];
    expect(hitRow).toBe("3 exact: zqxy: 目标词在frontmatter里");
  });

  it("正文前散行命中：其前印 [preamble]", () => {
    const { idx } = build(DOC_MAIN);
    const { text } = fmtMain([hit(idx, 5, 5)]);
    expect(text).toBe("[preamble]\n5 exact: intro 目标词 在正文前散行。");
  });

  it("章节内命中：维持现有锚点行，不出现 [section]", () => {
    const { idx } = build(DOC_MAIN);
    const { text } = fmtMain([hit(idx, 8, 5)]);
    expect(text).toBe("# 第一节 {7-11}\n8 exact: 正文里也有目标词。");
    expect(text).not.toContain("[section]");
    expect(text).not.toContain("[frontmatter]");
    expect(text).not.toContain("[preamble]");
  });
});

describe("同区域 run-length 与区域切换", () => {
  it("同一区域连续命中只印一次标签", () => {
    // frontmatter 两行（2、3）连续命中：标签只一次
    const twoHitDoc = ["---", "title: 目标词甲", "zqxy: 目标词乙", "---", "", "# 正文", "正文。"].join("\n");
    const parsed = parseStructure(twoHitDoc);
    const idx = buildSearchIndex(indexSections(parsed).roots, twoHitDoc, buildLineStarts(twoHitDoc));
    const hits: SearchHit[] = [2, 3].map((line) => ({
      line,
      docId: idx.lineOwner.get(line)!,
      score: 5,
      method: "exact",
    }));
    const { text } = formatHits(hits, idx, { ...OPTS, frontmatterRange: parsed.frontmatterRange });
    expect(text).toBe(["[frontmatter]", "2 exact: title: 目标词甲", "3 exact: zqxy: 目标词乙"].join("\n"));
    expect(text.split("\n").filter((l) => l === "[frontmatter]")).toHaveLength(1);
  });

  it("frontmatter → preamble → 章节锚点的切换：标签/锚点各自正确出现", () => {
    const { idx } = build(DOC_MAIN);
    // 按分数降序构造：行3(frontmatter) > 行5(preamble) > 行8(第一节)
    const { text } = fmtMain([hit(idx, 3, 9), hit(idx, 5, 5), hit(idx, 8, 1)]);
    expect(text).toBe(
      [
        "[frontmatter]",
        "3 exact: zqxy: 目标词在frontmatter里",
        "[preamble]",
        "5 exact: intro 目标词 在正文前散行。",
        "# 第一节 {7-11}",
        "8 exact: 正文里也有目标词。",
      ].join("\n"),
    );
  });

  it("region 切换经章节后再回前置散行：标签重印（不靠相邻行号推断）", () => {
    const { idx } = build(DOC_MAIN);
    // 顺序：章节命中(8) → preamble(5) → 章节命中(11)
    const { text } = fmtMain([hit(idx, 8, 9), hit(idx, 5, 5), hit(idx, 11, 1)]);
    const lines = text.split("\n");
    expect(lines[0]).toBe("# 第一节 {7-11}");
    expect(lines).toContain("[preamble]");
    // 章节命中后回散行要重印标签；两个章节锚点都在
    expect(lines.filter((l) => l === "[preamble]")).toHaveLength(1);
    expect(lines.filter((l) => l === "## 第二节 {10-11}")).toHaveLength(1);
  });
});

describe("无 frontmatter 文档", () => {
  it("不出现 [frontmatter]；前置散行命中出现 [preamble]", () => {
    const doc = ["前言 目标词", "", "# 标题", "正文 目标词"].join("\n");
    const parsed = parseStructure(doc);
    const idx = buildSearchIndex(indexSections(parsed).roots, doc, buildLineStarts(doc));
    const hits: SearchHit[] = [{ line: 1, docId: idx.lineOwner.get(1)!, score: 5, method: "exact" }];
    const { text } = formatHits(hits, idx, { ...OPTS, frontmatterRange: parsed.frontmatterRange });
    expect(text).toBe("[preamble]\n1 exact: 前言 目标词");
    expect(text).not.toContain("[frontmatter]");
  });
});

describe("退化档：只有 frontmatter、无正文（有意取舍，非缺陷）", () => {
  // DESIGN §三.1 退化档例外：无正文时 indexAsChunks 用 {1, lineCount} 单个 chunk 覆盖全文，frontmatter 行
  // 归属该 chunk（structure_level=paragraphs）而非 PREAMBLE 桶，整份文件就是一个块、没有「章节内外」可分，
  // 故【不印 [frontmatter]】。这是与 DESIGN §五「lineOwner 无该行才算无章节归属」一致的有意取舍。命中行仍属
  // 该 chunk，照抄 section_line 可读回——仍是有效定位凭据。
  const DOC_FM_ONLY = ["---", "title: 目标词only", "---"].join("\n");

  it("命中行不印 [frontmatter]；frontmatter 区间仍记录；命中行仍是有效定位凭据", () => {
    const parsed = parseStructure(DOC_FM_ONLY);
    // 区间照常在解析产物里（内部字段），只是退化档不据此印标签
    expect(parsed.frontmatterRange).toEqual({ startLine: 1, endLine: 3 });
    const indexed = indexSections(parsed);
    expect(indexed.structureLevel).toBe("paragraphs");
    const idx = buildSearchIndex(indexed.roots, DOC_FM_ONLY, buildLineStarts(DOC_FM_ONLY));
    // frontmatter 行归属单个 chunk，不是 PREAMBLE 桶
    expect(idx.lineOwner.get(2)).toBe("chunk-1");
    const { text } = formatHits([{ line: 2, docId: "chunk-1", score: 5, method: "exact" }], idx, {
      ...OPTS,
      frontmatterRange: parsed.frontmatterRange,
    });
    expect(text).toBe("2 exact: title: 目标词only");
    expect(text).not.toContain("[frontmatter]");
    // 命中行是该 chunk 内的行，section 可按 section_line=2 定位（有效定位）
    expect(idx.lineOwner.has(2)).toBe(true);
  });
});
