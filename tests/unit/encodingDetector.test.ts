/**
 * 编码探测器解析单测：
 * 覆盖 off/chardet/auto 配置派发、英文回退 warning、探测异常不外溢、
 * 以及从 ~/.smartread 安全解析且拒绝从任意 cwd/node_modules 加载。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEncodingDetector, type EncodingDetector } from "../../src/pipeline/encodingDetector.js";

const TMP = resolve(fileURLToPath(new URL("../.tmp/encoding-detector/", import.meta.url)));

const probe = (encoding: string): EncodingDetector => ({ detect: () => ({ encoding, confidence: 0.9 }) });

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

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

  it("chardet 不可用：回退 null 并返回英文 warning", async () => {
    const { detector, warning } = await resolveEncodingDetector("chardet", () => Promise.resolve(null));
    expect(detector).toBeNull();
    expect(warning).toBe(
      'encodingDetector="chardet" but chardet is unavailable (not installed or failed to load); falling back to GB18030 for non-UTF-8 files',
    );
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
    expect(warning).toContain("falling back to GB18030");
  });
});

describe("默认探测安全边界：只认 ~/.smartread，不从任意 cwd 加载", () => {
  function writeFakeChardet(baseDir: string, encoding: string): void {
    const pkgDir = join(baseDir, "node_modules", "chardet");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "index.js"),
      `module.exports = { detect: () => ({ encoding: ${JSON.stringify(encoding)}, confidence: 0.95 }) };\n`,
      "utf8",
    );
  }

  it("能从 ~/.smartread/node_modules 解析可选 chardet", async () => {
    const fakeHome = join(TMP, "home-with-chardet");
    writeFakeChardet(join(fakeHome, ".smartread"), "Big5");
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("USERPROFILE", fakeHome);
    try {
      const { detector, warning } = await resolveEncodingDetector("chardet");
      expect(warning).toBeUndefined();
      expect(detector).not.toBeNull();
      expect(detector!.detect(Buffer.from("abc"))).toEqual({ encoding: "Big5", confidence: 0.95 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("忽略当前工作目录 node_modules 中的 chardet，防止未受信任仓库执行任意代码", async () => {
    const emptyHome = join(TMP, "home-empty");
    const untrustedCwd = join(TMP, "untrusted-repo");
    mkdirSync(emptyHome, { recursive: true });
    writeFakeChardet(untrustedCwd, "EVIL_CWD");
    vi.stubEnv("HOME", emptyHome);
    vi.stubEnv("USERPROFILE", emptyHome);
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(untrustedCwd);
    try {
      const { detector, warning } = await resolveEncodingDetector("chardet");
      expect(detector).toBeNull();
      expect(warning).toContain("chardet is unavailable");
    } finally {
      cwdSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
