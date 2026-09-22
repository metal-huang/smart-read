/**
 * 大纲呈现与翻页单测（设计 M2.5 §4.2；裁定 7 翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动）。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { indexSections } from "../../src/pipeline/sectionIndexer.js";
import { outlineLine, paginateOutline, renderOutline, renderOutlineLines } from "../../src/pipeline/outlineRender.js";
import { estimateHeuristic, estimateTokens } from "../../src/tokenEstimator.js";
import { CONFIG } from "../../src/config.js";
import type { StructureScore } from "../../src/types.js";

/** 每节都带足够正文：全文 token 撑得住大纲成本比，档位稳在 tree，折叠与翻页才是本用例的变量 */
const BODY = "\n正文若干段，用来把全文规模撑住，免得大纲成本比触发瘦身档位。\n\n".repeat(10);
const DEEP = `# A${BODY}## A1${BODY}### A11${BODY}#### A111${BODY}## A2${BODY}# B${BODY}`;
/** 同一棵标题树、正文削到一行：大纲成本必然贵过正文 → compact 档 */
const THIN = "# A\n\na\n\n## A1\n\na1\n\n### A11\n\na11\n\n#### A111\n\nx\n\n## A2\n\na2\n\n# B\n\nb\n";

const GOOD: StructureScore = { score: 0.8, metrics: { heading_density: 3, avg_paragraph_tokens: 40, lexical_cohesion: 0.2, top_term_dispersion: 0.4 }, strategy_hint: "结构良好" };
const POOR: StructureScore = { ...GOOD, score: 0.2 };

const rootsOf = (src: string) => indexSections(parseStructure(src)).roots;
/** 与生产同口径：大纲成本按渲染出的目录行算（裁定 20 换了载体，成本口径随载体走） */
const cost = (entries: ReturnType<typeof renderOutline>["entries"]): number =>
  entries.reduce((sum, e) => sum + estimateHeuristic(outlineLine(e)), 0);
const renderDeep = (score: StructureScore | undefined = GOOD) =>
  renderOutline(rootsOf(DEEP), score, false, estimateTokens(DEEP));

describe("render：折叠是纯变换", () => {
  it("高分 → 完整树按文档序展开（前序），form=tree 且条目数=节数", () => {
    const rendered = renderOutline(rootsOf(DEEP), GOOD, false, estimateTokens(DEEP));
    expect(rendered.presentation).toEqual({ form: "tree", folded_below_level: null, encoding: "markdown" });
    expect(rendered.entries.map((e) => e.section_id)).toEqual([
      "s-a", "s-a--a1", "s-a--a1--a11", "s-a--a1--a11--a111", "s-a--a2", "s-b",
    ]);
    expect(rendered.entries.length).toBe(rendered.totalEntries);
  });

  it("低分 → 只呈现前 N 层，父节点保留 children_count，form=flattened", () => {
    const rendered = renderOutline(rootsOf(DEEP), POOR, false, estimateTokens(DEEP));
    expect(rendered.presentation).toEqual({
      form: "flattened",
      folded_below_level: CONFIG.outlineFoldKeepLevels,
      encoding: "markdown",
    });
    expect(rendered.entries.map((e) => e.section_id)).toEqual(["s-a", "s-a--a1", "s-a--a2", "s-b"]);
    expect(rendered.entries.length).toBeLessThan(rendered.totalEntries);
    expect(rendered.entries[0]!.children_count).toBe(2); // A 的两个子节仍在计数里，只是不呈现
    const a1 = rendered.entries.find((e) => e.section_id === "s-a--a1")!;
    expect(a1.children_count).toBe(1); // 被折叠的子树靠 children_count + depth=1 下钻恢复
  });

  it("同输入两次渲染序列全等（无状态、不改文档）", () => {
    const roots = rootsOf(DEEP);
    const tokens = estimateTokens(DEEP);
    expect(renderOutline(roots, POOR, false, tokens).entries).toEqual(renderOutline(roots, POOR, false, tokens).entries);
  });

  it("降级段落组列表即 flattened，且没有折叠线", () => {
    const src = "第一段内容。\n\n第二段内容。\n";
    const rendered = renderOutline(rootsOf(src), POOR, true, estimateTokens(src));
    expect(rendered.presentation).toEqual({ form: "flattened", folded_below_level: null, encoding: "markdown" });
    expect(rendered.entries.length).toBeGreaterThan(0);
  });

  it("低分但本就浅于折叠线 → 无条目被丢，form 仍为 tree（form 说真话）", () => {
    const src = "# 甲\n\n内容。\n\n## 乙\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), POOR, false, estimateTokens(src));
    expect(rendered.presentation.folded_below_level).toBeNull();
    expect(rendered.presentation.form).not.toBe("flattened");
  });
});

/** 每章三层：n 章 → 3n 条，用来精确卡在骨架折叠门槛两侧 */
const chapters = (n: number) =>
  Array.from({ length: n }, (_, i) => `# 第${i + 1}章${BODY}## ${i + 1}.1 节${BODY}### ${i + 1}.1.1 小节${BODY}`).join("\n");

describe("render：折叠的第二个触发面——大目录先给骨架（2026-09-22 裁定）", () => {
  it("条目数刚过门槛（81）→ 结构良好的文档也只给前两层，深层以 children_count 表意", () => {
    const src = chapters(27);
    const rendered = renderOutline(rootsOf(src), GOOD, false, estimateTokens(src));
    expect(rendered.totalEntries).toBe(81); // 全文节数不因折叠而改口
    expect(rendered.entries.length).toBe(54); // 只剩章 + 节
    expect(rendered.presentation.form).toBe("flattened");
    expect(rendered.presentation.folded_below_level).toBe(CONFIG.outlineFoldKeepLevels);
    expect(rendered.entries.every((e) => e.level <= CONFIG.outlineFoldKeepLevels)).toBe(true);
    expect(rendered.entries.at(-1)!.children_count).toBe(1); // 被折掉的第三层仍可从父节 depth=1 展开
  });

  it("门槛以下（78 条）三层全铺开——不为小目录动手脚", () => {
    const src = chapters(26);
    const rendered = renderOutline(rootsOf(src), GOOD, false, estimateTokens(src));
    expect(rendered.entries.length).toBe(78);
    expect(rendered.presentation.folded_below_level).toBeNull();
  });

  it("降级模式永不按规模折叠（段落组本就是平铺，折无可折）", () => {
    const src = chapters(27);
    const rendered = renderOutline(rootsOf(src), GOOD, true, estimateTokens(src));
    expect(rendered.entries.length).toBe(81);
    expect(rendered.presentation.folded_below_level).toBeNull();
  });

  it("折叠是纯变换：同输入的骨架序列逐条全等", () => {
    const roots = rootsOf(chapters(27));
    const tokens = estimateTokens(chapters(27));
    expect(renderOutline(roots, GOOD, false, tokens).entries).toEqual(renderOutline(roots, GOOD, false, tokens).entries);
  });
});

describe("render：schema 经济化档位（裁定 12②③）", () => {
  it("内部节点不给 preview，叶子给（preview 自适应）", () => {
    const rendered = renderDeep();
    const internal = rendered.entries.filter((e) => e.children_count > 0);
    const leaves = rendered.entries.filter((e) => e.children_count === 0);
    expect(internal.length).toBeGreaterThan(0);
    expect(leaves.length).toBeGreaterThan(0);
    expect(internal.every((e) => e.summary_preview === "")).toBe(true);
    expect(leaves.every((e) => e.summary_preview.length > 0)).toBe(true);
  });

  it("导航成本压过正文 → 降 compact 档，叶子 preview 缩水到 compactPreviewChars", () => {
    // 同一棵标题树，正文从"厚"变"薄"：薄正文里大纲就是比领土贵（wide 型同理，与评分无关）
    const thin = renderOutline(rootsOf(THIN), GOOD, false, estimateTokens(THIN));
    expect(thin.presentation.form).toBe("compact");
    expect(thin.entries.every((e) => e.summary_preview.length <= CONFIG.compactPreviewChars)).toBe(true);
    expect(cost(thin.entries)).toBeGreaterThan(estimateTokens(THIN) * CONFIG.outlineCompactOverheadRatio);
    const thick = renderDeep();
    expect(thick.presentation.form).toBe("tree");
    expect(cost(thick.entries)).toBeLessThanOrEqual(estimateTokens(DEEP) * CONFIG.outlineCompactOverheadRatio);
  });

  it("大纲载体恒为 markdown（裁定 20）——条目多少不再换载体", () => {
    const many = ["# 根\n"];
    for (let i = 0; i < CONFIG.rowTableMinRows; i++) many.push(`## 节${i}\n\n正文${i}。\n`);
    const src = many.join("\n");
    const big = renderOutline(rootsOf(src), GOOD, false, estimateTokens(src));
    expect(big.totalEntries).toBeGreaterThanOrEqual(CONFIG.rowTableMinRows);
    // 原口径是"整表达阈值切 CSV、不足给 JSON"；裁定 20 之后大纲只有一种载体。
    // 行式那套（src/rowTable.ts）留给列表类负载，其转义行为由 rowTable 单测自证
    expect(big.presentation.encoding).toBe("markdown");
    const small = renderOutline(rootsOf("# 甲\n\n内容。\n\n## 乙\n\n内容。\n"), GOOD, false, 100);
    expect(small.presentation.encoding).toBe("markdown");
  });

  it("目录行形态：井号来自原文、尾注三项齐（{起-止 子节数 规模}）", () => {
    const src = "# 根\n\n正文。\n\n## 甲 服务划分\n\n内容若干。\n\n## 乙\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, false, estimateTokens(src));
    const lines = renderOutlineLines(rendered.entries).split("\n");
    expect(lines).toHaveLength(rendered.entries.length);
    expect(lines[0]).toMatch(/^# 根 \{\d+-\d+ \d+ [\d.]+k?\}$/);
    // 层级不合成：井号数就是原文的井号数，多印一遍会让"这一行逐字等于源文件那一行"破功
    expect(lines[1]!.startsWith("## 甲 服务划分 {")).toBe(true);
    expect(renderOutlineLines([])).toBe("");
  });

  it("setext 标题在目录里没有井号——按裁定照原文印、不补", () => {
    const src = "概述\n=====\n\n正文。\n\n# 另一节\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, false, estimateTokens(src));
    expect(renderOutlineLines(rendered.entries).split("\n")[0]).toMatch(/^概述 \{/);
  });
});

describe("paginate：序列上的确定性窗口", () => {
  const all = renderOutline(rootsOf(DEEP), GOOD, false, estimateTokens(DEEP)).entries;

  it("首窗成本 ≤ 预算（首条独占超预算时仍交付，保证续读前进）", () => {
    const window = paginateOutline(all, CONFIG.overviewTokenBudget, 0);
    expect(window.entries.length).toBeGreaterThan(0);
    expect(window.entries.length).toBeLessThanOrEqual(all.length);
    if (window.entries.length > 1) expect(cost(window.entries)).toBeLessThanOrEqual(CONFIG.overviewTokenBudget);
  });

  it("各窗拼接 = 完整呈现序列（不重不漏不错序）", () => {
    const budget = 1; // 逼出多窗
    const collected: typeof all = [];
    let offset = 0;
    let windows = 0;
    for (;;) {
      const w = paginateOutline(all, budget, offset);
      expect(w.entries.length).toBeGreaterThan(0); // 必有前进量，否则续读死锁
      collected.push(...w.entries);
      windows++;
      if (!w.truncated) break;
      offset = w.next_outline_offset!;
      expect(offset).toBe(collected.length);
      if (++windows > 50) throw new Error("翻页未收敛");
    }
    expect(collected.map((e) => e.section_id)).toEqual(all.map((e) => e.section_id));
    expect(windows).toBeGreaterThan(1);
  });

  it("偏移即折叠后序列的序位：窗口边界不因压平而错位（裁定 11 守卫）", () => {
    const folded = renderOutline(rootsOf(DEEP), POOR, false, estimateTokens(DEEP)).entries;
    const w = paginateOutline(folded, CONFIG.overviewTokenBudget, 1);
    expect(w.entries[0]!.section_id).toBe(folded[1]!.section_id);
    expect(w.next_outline_offset).toBeNull(); // 折叠后序列很短，一窗装得下
  });

  it("偏移超出序列长度 → 空窗 + truncated=false，续读闭环自然收尾", () => {
    const w = paginateOutline(all, CONFIG.overviewTokenBudget, all.length + 3);
    expect(w.entries).toHaveLength(0);
    expect(w.truncated).toBe(false);
    expect(w.next_outline_offset).toBeNull();
  });
});
