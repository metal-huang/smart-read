/** Token 计量单测：折算口径（2026-09-24 裁定 23 摘掉真编码器后，仓库里只剩这一把尺子）。 */
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../../src/tokenEstimator.js";

describe("estimateTokens", () => {
  it("同输入同输出（预算装箱依赖它，不能有状态）", () => {
    const text = "你好，世界 hello world";
    expect(estimateTokens(text)).toBe(estimateTokens(text));
  });

  it("空文本为 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("非 CJK 按 3 字符/token 向上取整", () => {
    expect(estimateTokens("abcdefgh")).toBe(3);
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("ab")).toBe(1);
  });

  it("CJK 逐字按 1.5 token 计，与西文部分相加", () => {
    expect(estimateTokens("中文汉字")).toBe(6);
    expect(estimateTokens("中文abc")).toBe(4); // 2 字 × 1.5 + 3 字符 ÷ 3
  });

  it("全角标点与假名也算 CJK 区段（日文混排不该被当西文除以 3）", () => {
    expect(estimateTokens("カタカナ")).toBe(6);
    expect(estimateTokens("！？。")).toBe(5); // 3 个全角标点 × 1.5
  });

  it("单调：加长绝不使估算变小（否则翻页游标会算出自相矛盾的窗口）", () => {
    const base = "第一段内容。\n\n";
    let prev = estimateTokens(base);
    for (let i = 0; i < 30; i++) {
      const next = estimateTokens(base.repeat(i + 2));
      expect(next).toBeGreaterThanOrEqual(prev);
      prev = next;
    }
  });

  it("权重对中文取高不取低（cl100k 时代实测中文 1.1–1.2 token/字，折算取 1.5）", () => {
    const chars = 1000;
    expect(estimateTokens("文".repeat(chars)) / chars).toBeGreaterThanOrEqual(1.2);
  });

  it("计量成本随长度线性，不重现平方级编码（裁定 23 摘掉 BPE 的正身收益）", () => {
    const cost = (n: number): number => {
      const text = "文".repeat(n);
      const start = performance.now();
      for (let i = 0; i < 20; i++) estimateTokens(text);
      return performance.now() - start;
    };
    const small = cost(2_000);
    const big = cost(8_000); // 长度 4 倍
    expect(big).toBeLessThan(small * 12); // 线性应为 ~4 倍；平方会是 ~16 倍以上
  });
});
