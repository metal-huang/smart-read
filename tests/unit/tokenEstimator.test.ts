/** Token 估算单测：tiktoken 主路径 + 启发式降级。 */
import { describe, expect, it } from "vitest";
import { estimateHeuristic, estimateTokens, tokenEstimateMethod } from "../../src/tokenEstimator.js";

describe("estimateTokens", () => {
  it("正常运行时使用 tiktoken（离线）", () => {
    expect(tokenEstimateMethod()).toBe("tiktoken");
  });

  it("估算确定性：同输入同输出", () => {
    expect(estimateTokens("你好，世界 hello world")).toBe(estimateTokens("你好，世界 hello world"));
  });

  it("空文本为 0 token", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("中英文混合文本估算在合理区间（启发式的 0.3~3 倍内）", () => {
    const text = "架构总览 architecture overview".repeat(10);
    const est = estimateTokens(text);
    expect(est).toBeGreaterThan(0);
    expect(est).toBeLessThan(estimateHeuristic(text) * 3);
    expect(est).toBeGreaterThan(estimateHeuristic(text) * 0.3);
  });
});

describe("estimateHeuristic", () => {
  it("非 CJK 按 3 字符/token 向上取整", () => {
    expect(estimateHeuristic("abcdefgh")).toBe(3);
    expect(estimateHeuristic("abc")).toBe(1);
    expect(estimateHeuristic("")).toBe(0);
  });

  it("CJK 逐字按 1.5 token 计（中文 1 字≈1.2 token，取高不取低）", () => {
    expect(estimateHeuristic("中文汉字")).toBe(6);
    expect(estimateHeuristic("中文abc")).toBe(4); // 2 字×1.5 + 3 字符÷3
  });

  it("对纯中文文本启发式不低于精确值（预算封顶靠它，低估会超发）", () => {
    const text = "第一章 架构总览：服务划分与数据流设计说明".repeat(4);
    expect(estimateHeuristic(text)).toBeGreaterThanOrEqual(estimateTokens(text));
  });

  it("混合 JSON 与精确 BPE 同量级（0.5~2 倍内，防止权重失配）", () => {
    const json = JSON.stringify({
      section_id: "s-架构总览--服务划分--网关层",
      title: "### 1.1.1 网关层",
      level: 3,
      line_range: [10, 40],
      token_estimate: 1830,
      summary_preview: "网关层负责鉴权与路由分发",
      children_count: 4,
    });
    const ratio = estimateHeuristic(json) / estimateTokens(json);
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  });
});
