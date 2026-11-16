/**
 * 文本解码单测（DESIGN 20261116 非UTF8编码处理 §五/§六/§七）。
 *
 * 覆盖：BOM 嗅探顺序；UTF-8（有无 BOM）逐字节一致且无 notice；GBK 默认按 GB18030 正确解；
 * Big5/Shift-JIS 默认走 GB18030（语义错但成功）并如实提示可选配 chardet；假探针 + auto 按检测编码正确解；
 * 低置信度/白名单外回退 GB18030；UTF-16LE/BE 正确且带 notice；严格 UTF-8 与 GB18030 都失败 = 业务失败。
 * 样本用 Buffer 字面量构造（不走 iconv，也不新增 fixture 文件）。
 */
import { describe, expect, it } from "vitest";
import { decodeBytes, sniffBom } from "../../src/pipeline/textDecoder.js";
import type { EncodingDetector } from "../../src/pipeline/encodingDetector.js";

/** "# 标题\n\n中文内容测试\n" 的 GBK 字节 */
const GBK = Buffer.from([
  35, 32, 177, 234, 204, 226, 10, 10, 214, 208, 206, 196, 196, 218, 200, 221, 178, 226, 202, 212, 10,
]);
/** "# 標題\n\n繁體中文測試\n" 的 Big5 字节 */
const BIG5 = Buffer.from([
  35, 32, 188, 208, 195, 68, 10, 10, 193, 99, 197, 233, 164, 164, 164, 229, 180, 250, 184, 213, 10,
]);
/** "# 見出し\n\n日本語テスト\n" 的 Shift-JIS 字节 */
const SJIS = Buffer.from([
  35, 32, 140, 169, 143, 111, 130, 181, 10, 10, 147, 250, 150, 123, 140, 234, 131, 101, 131, 88, 131, 103, 10,
]);
/** "# Title\n\nHello world\n" 的 UTF-16LE（带 BOM）字节 */
const U16LE = Buffer.from([
  255, 254, 35, 0, 32, 0, 84, 0, 105, 0, 116, 0, 108, 0, 101, 0, 10, 0, 10, 0, 72, 0, 101, 0, 108, 0, 108, 0, 111, 0,
  32, 0, 119, 0, 111, 0, 114, 0, 108, 0, 100, 0, 10, 0,
]);
/** "# Title\n\nHello world\n" 的 UTF-16BE（带 BOM）字节 */
const U16BE = Buffer.from([
  254, 255, 0, 35, 0, 32, 0, 84, 0, 105, 0, 116, 0, 108, 0, 101, 0, 10, 0, 10, 0, 72, 0, 101, 0, 108, 0, 108, 0, 111, 0,
  32, 0, 119, 0, 111, 0, 114, 0, 108, 0, 100, 0, 10,
]);
const UTF8 = Buffer.from("# Hello\n\nWorld\n", "utf8");

const fakeDetector = (encoding: string, confidence: number): EncodingDetector => ({
  detect: () => ({ encoding, confidence }),
});
const decode = (bytes: Buffer, detector: EncodingDetector | null, choice: "off" | "chardet" | "auto") =>
  decodeBytes(bytes, { detector, choice });

describe("BOM 嗅探（先于 looksBinary）", () => {
  it("识别 UTF-8 / UTF-16LE / UTF-16BE BOM 与无 BOM", () => {
    expect(sniffBom(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))).toEqual({ encoding: "UTF-8", offset: 3 });
    expect(sniffBom(Buffer.from([0xff, 0xfe, 0x41, 0x00]))).toEqual({ encoding: "UTF-16LE", offset: 2 });
    expect(sniffBom(Buffer.from([0xfe, 0xff, 0x00, 0x41]))).toEqual({ encoding: "UTF-16BE", offset: 2 });
    expect(sniffBom(Buffer.from("# x"))).toBeNull();
  });

  it("UTF-32 的 4 字节 BOM 先于 UTF-16 识别，并标 unsupported", () => {
    // FF FE 00 00 前缀含 FF FE：必须先判成 UTF-32LE 而非 UTF-16LE
    expect(sniffBom(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]))).toEqual({
      encoding: "UTF-32LE",
      offset: 4,
      unsupported: true,
    });
    expect(sniffBom(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]))).toEqual({
      encoding: "UTF-32BE",
      offset: 4,
      unsupported: true,
    });
  });
});

describe("UTF-32（可识别但不支持）：业务失败，绝不返回乱码", () => {
  it("UTF-32LE（FF FE 00 00 开头）不被误当 UTF-16LE 解成含 NUL 乱码", () => {
    const r = decode(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]), null, "off");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("UTF-32LE");
      expect(r.reason).toContain("Save it as UTF-8");
    }
  });

  it("UTF-32BE（00 00 FE FF 开头）业务失败", () => {
    const r = decode(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]), null, "off");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("UTF-32BE");
      expect(r.reason).toContain("Save it as UTF-8");
    }
  });
});

describe("UTF-8（有无 BOM）：逐字节一致且无 notice", () => {
  it("无 BOM 严格 UTF-8 解出原文，无 notice", () => {
    const r = decode(UTF8, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# Hello\n\nWorld\n");
      expect(r.encoding).toBe("UTF-8");
      expect(r.notice).toBeUndefined();
    }
  });

  it("UTF-8 BOM 被剥掉，结果与无 BOM 一致，且无 notice", () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), UTF8]);
    const r = decode(withBom, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# Hello\n\nWorld\n");
      expect(r.notice).toBeUndefined();
    }
  });
});

describe("默认 GB18030（未启用/未安装探测）", () => {
  it("GBK 按 GB18030 正确解码，notice 如实声明并提示可安装 chardet", () => {
    const r = decode(GBK, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# 标题\n\n中文内容测试\n");
      expect(r.encoding).toBe("GB18030");
      expect(r.notice).toContain("decoded as GB18030");
      expect(r.notice).toContain("chardet");
      expect(r.notice).toContain("encodingDetector to auto");
    }
  });

  it("Big5 默认走 GB18030（可解但语义错），notice 如实并提示选配", () => {
    const r = decode(BIG5, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.encoding).toBe("GB18030");
      expect(r.notice).toContain("decoded as GB18030");
      expect(r.notice).toContain("chardet");
    }
  });

  it("探测器存在但配置为 off：不采用，仍走 GB18030 且提示可启用", () => {
    const r = decode(BIG5, fakeDetector("Big5", 0.99), "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.encoding).toBe("GB18030");
      expect(r.notice).toContain("install the optional chardet package");
    }
  });
});

describe("探测器采用（假探针 + chardet/auto）", () => {
  it("Big5 检测置信度达标：按 Big5 正确解码，notice 带编码与置信度", () => {
    const r = decode(BIG5, fakeDetector("Big5", 0.99), "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# 標題\n\n繁體中文測試\n");
      expect(r.encoding).toBe("Big5");
      expect(r.notice).toContain("detected Big5");
      expect(r.notice).toContain("0.99");
    }
  });

  it("Shift-JIS 检测（chardet 模式）：按 Shift_JIS 正确解码", () => {
    const r = decode(SJIS, fakeDetector("Shift_JIS", 0.8), "chardet");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# 見出し\n\n日本語テスト\n");
      expect(r.encoding).toBe("Shift_JIS");
      expect(r.notice).toContain("detected Shift_JIS");
    }
  });

  it("置信度不足：回退 GB18030，notice 如实附带检测结果", () => {
    const r = decode(BIG5, fakeDetector("Big5", 0.3), "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.encoding).toBe("GB18030");
      expect(r.notice).toContain("reported Big5");
      expect(r.notice).toContain("not trusted");
    }
  });

  it("编码不在可信白名单：回退 GB18030，notice 如实附带检测结果", () => {
    const r = decode(BIG5, fakeDetector("EUC-TW", 0.99), "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.encoding).toBe("GB18030");
      expect(r.notice).toContain("reported EUC-TW");
      expect(r.notice).toContain("not trusted");
    }
  });

  it("探测器抛异常视为不可用：GBK 仍按 GB18030 正确解码", () => {
    const thrower: EncodingDetector = {
      detect: () => {
        throw new Error("boom");
      },
    };
    const r = decode(GBK, thrower, "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# 标题\n\n中文内容测试\n");
      expect(r.encoding).toBe("GB18030");
    }
  });

  it("置信度显示向下取整：0.599 显示 0.59，绝不显示成跨过门槛的 0.6（P2-B）", () => {
    const r = decode(BIG5, fakeDetector("Big5", 0.599), "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.notice).toContain("confidence 0.59");
      expect(r.notice).not.toContain("confidence 0.6");
    }
  });

  it("置信度为 NaN：不印 NaN，省略置信度那一段（P2-C）", () => {
    const r = decode(BIG5, fakeDetector("Big5", Number.NaN), "auto");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.notice).toContain("reported Big5");
      expect(r.notice).not.toContain("NaN");
    }
  });
});

describe("UTF-16（带 BOM）：正确解码且带 notice", () => {
  it("UTF-16LE", () => {
    const r = decode(U16LE, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# Title\n\nHello world\n");
      expect(r.encoding).toBe("UTF-16LE");
      expect(r.notice).toBe("File decoded from UTF-16LE");
    }
  });

  it("UTF-16BE", () => {
    const r = decode(U16BE, null, "off");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("# Title\n\nHello world\n");
      expect(r.encoding).toBe("UTF-16BE");
      expect(r.notice).toBe("File decoded from UTF-16BE");
    }
  });

  it("FF FE 后接偶数长度的非 UTF-16 内容（解出 NUL）→ 业务失败，不返回成功但错的文本（P2-A）", () => {
    // 第 3/4 字节非 00 00，不会被 UTF-32 抢；当作 UTF-16LE 解出 "A\u0000B"，含 NUL ⇒ 拒读
    const r = decode(Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]), null, "off");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("UTF-16LE");
      expect(r.reason).toContain("NUL");
    }
  });
});

describe("严格 UTF-8 与 GB18030 都失败 = 业务失败（绝不返回乱码）", () => {
  it("0xFF 0xFF 0xFF 两档均解不了", () => {
    const r = decode(Buffer.from([0xff, 0xff, 0xff]), null, "off");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("could not be decoded as GB18030");
  });
});
