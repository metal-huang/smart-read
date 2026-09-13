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
  it("字符数/4 向上取整", () => {
    expect(estimateHeuristic("abcdefgh")).toBe(2);
    expect(estimateHeuristic("abc")).toBe(1);
    expect(estimateHeuristic("")).toBe(0);
  });
});
