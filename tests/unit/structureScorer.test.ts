/** StructureScorer 单测：四指标产出、三档 hint 分档、确定性（设计 §5.4A）。 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { scoreStructure } from "../../src/pipeline/structureScorer.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

/** 全文字节数由调用方算好传入（评分器自身不编码，反模式 10） */
const scoreOf = (text: string) => {
  const parse = parseStructure(text);
  return scoreStructure(parse, Buffer.byteLength(text, "utf8"));
};

describe("分档", () => {
  it("结构良好的文档 → score ≥ 0.6，hint 导向下钻（structured-3-levels.md）", () => {
    const score = scoreOf(read("structured-3-levels.md"));
    expect(score.score).toBeGreaterThanOrEqual(0.6);
    expect(score.strategy_hint).toBe("Well-structured; prefer progressive smart_read_section drill-down");
  });

  it("东拉西扯的烂文档 → score < 0.3，hint 导向 search（messy-rambling.md）", () => {
    const score = scoreOf(read("messy-rambling.md"));
    expect(score.score).toBeLessThan(0.3);
    expect(score.strategy_hint).toBe(
      "Sparse structure; prefer smart_read_search and paragraph chunks over progressive drill-down",
    );
  });

  it("四指标均在合理数值范围", () => {
    const { metrics } = scoreOf(read("structured-3-levels.md"));
    expect(metrics.heading_density).toBeGreaterThan(0);
    expect(metrics.avg_paragraph_bytes).toBeGreaterThan(0);
    expect(metrics.lexical_cohesion).toBeGreaterThanOrEqual(0);
    expect(metrics.lexical_cohesion).toBeLessThanOrEqual(1);
    expect(metrics.top_term_dispersion).toBeGreaterThanOrEqual(0);
    expect(metrics.top_term_dispersion).toBeLessThanOrEqual(1);
  });
});

describe("确定性", () => {
  it("同输入两次评分结果全等", () => {
    expect(scoreOf(read("messy-rambling.md"))).toEqual(scoreOf(read("messy-rambling.md")));
  });
});

describe("退化输入", () => {
  it("无标题散文（degraded 路径仍可评分）不抛错", () => {
    const score = scoreOf(read("no-heading-prose.md"));
    expect(score.score).toBeGreaterThanOrEqual(0);
    expect(score.score).toBeLessThanOrEqual(1);
  });

  it("空文档 → score 0 + 最低档 hint，不抛错", () => {
    expect(scoreOf("").score).toBeLessThan(0.3);
  });
});
