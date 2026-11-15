/**
 * 编码探测器解析单测（DESIGN 20261116 非UTF8编码处理 §四，照 wordTokenizer 的 jieba 探针）。
 * 覆盖：off 不加载；chardet/auto 可用即返回探针；chardet 不可用回退默认并 warning；
 * auto 不可用静默回退；探测外溢不抛错。探针一律打桩，不真装 chardet。
 */
import { describe, expect, it } from "vitest";
import { resolveEncodingDetector, type EncodingDetector } from "../../src/pipeline/encodingDetector.js";

const probe = (encoding: string): EncodingDetector => ({ detect: () => ({ encoding, confidence: 0.9 }) });

describe("resolveEncodingDetector 配置派发", () => {
  it("off：从不加载探针，返回 null 且无 warning", async () => {
    let called = false;
    const { detector, warning } = await resolveEncodingDetector("off", () => {
      called = true;
      return Promise.resolve(probe("Big5"));
    });
    expect(detector).toBeNull();
    expect(warning).toBeUndefined();
    expect(called).toBe(false);
  });

  it("chardet 可用：返回探针", async () => {
    const { detector, warning } = await resolveEncodingDetector("chardet", () => Promise.resolve(probe("Big5")));
    expect(detector).not.toBeNull();
    expect(warning).toBeUndefined();
  });

  it("chardet 不可用：回退 null 并 warning 点名", async () => {
    const { detector, warning } = await resolveEncodingDetector("chardet", () => Promise.resolve(null));
    expect(detector).toBeNull();
    expect(warning).toContain("chardet");
    expect(warning).toContain("GB18030");
  });

  it("auto 可用：返回探针", async () => {
    const { detector } = await resolveEncodingDetector("auto", () => Promise.resolve(probe("Shift_JIS")));
    expect(detector).not.toBeNull();
  });

  it("auto 不可用：静默回退 null，无 warning", async () => {
    const { detector, warning } = await resolveEncodingDetector("auto", () => Promise.resolve(null));
    expect(detector).toBeNull();
    expect(warning).toBeUndefined();
  });

  it("探测抛异常视为不可用，不外溢", async () => {
    const { detector, warning } = await resolveEncodingDetector("chardet", () => Promise.reject(new Error("boom")));
    expect(detector).toBeNull();
    expect(warning).toBeDefined();
  });
});
