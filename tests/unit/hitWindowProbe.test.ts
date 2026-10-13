/**
 * 命中行取窗不变量模糊探针·smoke 档（全量档在 bench/hitWindowProbeRun.ts，npx tsx 手跑）。
 * 固定 seed 的少量用例进单测当回归守卫：探针对行为契约断言（五不变量），实现重写
 * 不需改用例——与钉死用例互补（钉死用例钉窗形，规则改判时成批作废，v2.1 已发生）。
 */
import { describe, expect, it } from "vitest";
import { runProbe } from "../../tools/hitWindowProbe.js";

describe("命中行取窗不变量探针 smoke 档", () => {
  it("固定两 seed 共 300 例五不变量全零（A≤330/B 不重复/C 记账/D 无半词/E 单调切片）", () => {
    expect(runProbe(0x2f6e2b1, 150).violations).toEqual([]);
    expect(runProbe(0x51ed, 150).violations).toEqual([]);
  });
});
