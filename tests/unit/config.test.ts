/**
 * CONFIG 常量关系钉（2026-10-06 台账「守卫与度量五条恒绿」条 4）。
 * 只钉"常量之间的关系"，不钉阈值数值本身——数值是设计裁定，改数值须走 DESIGN 回写。
 */
import { describe, expect, it } from "vitest";
import { CONFIG } from "../../src/config.js";

describe("CONFIG 双 40 KB 闸的关系", () => {
  it("searchResponseMaxBytes 与 outlineWindowMaxBytes 同尺同值（有意并存两常量）", () => {
    // 同尺同源：同一把"单次工具结果进上下文 ≈1 万 token、4 B ≈ 1 token"的尺子
    // （推导见 DESIGN M2.5 裁定 22；批 B 裁定 2 沿用）。有意并存为两个常量：
    // 大纲窗与 search 响应是两条独立预算，将来要分开调时互不受牵连。
    // 谁要改成不等，先改 DESIGN 写明理由，再回来删本钉。
    expect(CONFIG.searchResponseMaxBytes).toBe(CONFIG.outlineWindowMaxBytes);
  });
});
