/**
 * 大纲呈现与翻页单测（设计 M2.5 §4.2；裁定 7 翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动）。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { indexSections } from "../../src/pipeline/sectionIndexer.js";
import { paginateOutline, renderOutline } from "../../src/pipeline/outlineRender.js";
import { estimateHeuristic } from "../../src/tokenEstimator.js";
import { CONFIG } from "../../src/config.js";
import type { StructureScore } from "../../src/types.js";

const DEEP = `# A
a 直接内容。
## A1
a1 内容。
### A11
a11 内容。
#### A111
a111 内容。
## A2
a2 内容。
# B
b 内容。
`;

const GOOD: StructureScore = { score: 0.8, metrics: { heading_density: 3, avg_paragraph_tokens: 40, lexical_cohesion: 0.2, top_term_dispersion: 0.4 }, strategy_hint: "结构良好" };
const POOR: StructureScore = { ...GOOD, score: 0.2 };

const rootsOf = (src: string) => indexSections(parseStructure(src)).roots;
const cost = (entries: ReturnType<typeof renderOutline>["entries"]): number =>
  entries.reduce((sum, e) => sum + estimateHeuristic(JSON.stringify(e)), 0);

describe("render：折叠是纯变换", () => {
  it("高分 → 完整树按文档序展开（前序），form=tree 且条目数=节数", () => {
    const rendered = renderOutline(rootsOf(DEEP), GOOD, false);
    expect(rendered.presentation).toEqual({ form: "tree", folded_below_level: null });
    expect(rendered.entries.map((e) => e.section_id)).toEqual([
      "s-a", "s-a--a1", "s-a--a1--a11", "s-a--a1--a11--a111", "s-a--a2", "s-b",
    ]);
    expect(rendered.entries.length).toBe(rendered.totalEntries);
  });

  it("低分 → 只呈现前 N 层，父节点保留 children_count，form=flattened", () => {
    const rendered = renderOutline(rootsOf(DEEP), POOR, false);
    expect(rendered.presentation).toEqual({ form: "flattened", folded_below_level: CONFIG.outlineFoldKeepLevels });
    expect(rendered.entries.map((e) => e.section_id)).toEqual(["s-a", "s-a--a1", "s-a--a2", "s-b"]);
    expect(rendered.entries.length).toBeLessThan(rendered.totalEntries);
    expect(rendered.entries[0]!.children_count).toBe(2); // A 的两个子节仍在计数里，只是不呈现
    const a1 = rendered.entries.find((e) => e.section_id === "s-a--a1")!;
    expect(a1.children_count).toBe(1); // 被折叠的子树靠 children_count + depth=1 下钻恢复
  });

  it("同输入两次渲染序列全等（无状态、不改文档）", () => {
    const roots = rootsOf(DEEP);
    expect(renderOutline(roots, POOR, false).entries).toEqual(renderOutline(roots, POOR, false).entries);
  });

  it("降级段落组列表即 flattened，且没有折叠线", () => {
    const rendered = renderOutline(rootsOf("第一段。\n\n第二段。\n"), POOR, true);
    expect(rendered.presentation).toEqual({ form: "flattened", folded_below_level: null });
    expect(rendered.entries.length).toBeGreaterThan(0);
  });

  it("低分但本就浅于折叠线 → 无条目被丢，form 仍为 tree（form 说真话）", () => {
    const rendered = renderOutline(rootsOf("# 甲\n\n内容。\n\n## 乙\n\n内容。\n"), POOR, false);
    expect(rendered.presentation).toEqual({ form: "tree", folded_below_level: null });
  });
});

describe("paginate：序列上的确定性窗口", () => {
  const all = renderOutline(rootsOf(DEEP), GOOD, false).entries;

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
    const folded = renderOutline(rootsOf(DEEP), POOR, false).entries;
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
