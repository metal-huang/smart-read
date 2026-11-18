/**
 * 非 UTF-8 编码处理端到端验收（DESIGN 20261116 非UTF8编码处理 §九）。
 *
 * 真实 outline/section/search 走完整 MCP 链路，样本用 Buffer 字面量构造（不新增 fixture 文件）。
 * 覆盖：GBK 默认按 GB18030 正确解且三工具都带 notice；Big5/Shift-JIS 默认走 GB18030 并提示选配；
 * 假探针 + encodingDetector=auto 时按检测编码正确解并带编码与置信度；UTF-16LE/BE 正确且带 notice；
 * UTF-8 逐字节一致且无编码 notice；严格 UTF-8 与 GB18030 都失败 = 三工具业务失败。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import type { EncodingDetector } from "../../src/pipeline/encodingDetector.js";

const TMP = fileURLToPath(new URL("../.tmp/encoding-detection/", import.meta.url));
const ABSENT_CONFIG = join(TMP, "absent-config.json");
const AUTO_CONFIG = join(TMP, "auto-config.json");
const CHARDET_CONFIG = join(TMP, "chardet-config.json");

const GBK = Buffer.from([
  35, 32, 177, 234, 204, 226, 10, 10, 214, 208, 206, 196, 196, 218, 200, 221, 178, 226, 202, 212, 10,
]);
const BIG5 = Buffer.from([
  35, 32, 188, 208, 195, 68, 10, 10, 193, 99, 197, 233, 164, 164, 164, 229, 180, 250, 184, 213, 10,
]);
const SJIS = Buffer.from([
  35, 32, 140, 169, 143, 111, 130, 181, 10, 10, 147, 250, 150, 123, 140, 234, 131, 101, 131, 88, 131, 103, 10,
]);
const U16LE = Buffer.from([
  255, 254, 35, 0, 32, 0, 84, 0, 105, 0, 116, 0, 108, 0, 101, 0, 10, 0, 10, 0, 72, 0, 101, 0, 108, 0, 108, 0, 111, 0,
  32, 0, 119, 0, 111, 0, 114, 0, 108, 0, 100, 0, 10, 0,
]);
const U16BE = Buffer.from([
  254, 255, 0, 35, 0, 32, 0, 84, 0, 105, 0, 116, 0, 108, 0, 101, 0, 10, 0, 10, 0, 72, 0, 101, 0, 108, 0, 108, 0, 111, 0,
  32, 0, 119, 0, 111, 0, 114, 0, 108, 0, 100, 0, 10,
]);
const BAD = Buffer.from([0xff, 0xff, 0xff]);
/** UTF-32LE：FF FE 00 00 前缀含 FF FE，必须被识别为不支持的 UTF-32 而非 UTF-16LE 乱码 */
const U32LE = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
const U32BE = Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]);
/** FF FE 后接偶数长度非 UTF-16 内容：当 UTF-16LE 解出含 NUL 的文本 ⇒ 轻校验拒读（P2-A） */
const U16BAD = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]);

const DOCS = {
  gbk: join(TMP, "gbk.md"),
  big5: join(TMP, "big5.md"),
  sjis: join(TMP, "sjis.md"),
  u16le: join(TMP, "u16le.md"),
  u16be: join(TMP, "u16be.md"),
  utf8: join(TMP, "utf8.md"),
  bad: join(TMP, "bad.md"),
  u32le: join(TMP, "u32le.md"),
  u32be: join(TMP, "u32be.md"),
  u16bad: join(TMP, "u16bad.md"),
};

const fakeDetector = (encoding: string, confidence: number): EncodingDetector => ({
  detect: () => ({ encoding, confidence }),
});

/** configPath 决定 policy.convenience.encodingDetector；detector 直接回填到 Runtime（模拟启动异步解析） */
async function setup(configPath: string, detector: EncodingDetector | null = null) {
  const rt = new Runtime({ configPath });
  if (detector) rt.encodingDetector = detector;
  const server = createSmartReadServer(rt);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const sectionContent = (e: Envelope): string => (e.payload as { content?: string }).content ?? "";
const outlineText = (e: Envelope): string =>
  (e.payload as { structure?: { outline?: string } }).structure?.outline ?? "";
const searchHits = (e: Envelope): number => (e.payload as { total_hits?: number }).total_hits ?? 0;
const notices = (e: Envelope): string[] => e.notices ?? [];
const hasNotice = (e: Envelope, needle: string): boolean => notices(e).some((n) => n.includes(needle));
/** DESIGN 20261118：outline 的 file_meta.encoding（小写规范化，恒定出现） */
const fileMetaEncoding = (e: Envelope): string | undefined =>
  (e.payload as { file_meta?: { encoding?: string } }).file_meta?.encoding;

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOCS.gbk, GBK);
  writeFileSync(DOCS.big5, BIG5);
  writeFileSync(DOCS.sjis, SJIS);
  writeFileSync(DOCS.u16le, U16LE);
  writeFileSync(DOCS.u16be, U16BE);
  writeFileSync(DOCS.utf8, Buffer.from("# Hello\n\nWorld\n", "utf8"));
  writeFileSync(DOCS.bad, BAD);
  writeFileSync(DOCS.u32le, U32LE);
  writeFileSync(DOCS.u32be, U32BE);
  writeFileSync(DOCS.u16bad, U16BAD);
  writeFileSync(AUTO_CONFIG, JSON.stringify({ encodingDetector: "auto" }), "utf8");
  writeFileSync(CHARDET_CONFIG, JSON.stringify({ encodingDetector: "chardet" }), "utf8");
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("GBK 默认（off）：三工具都按 GB18030 正确解码并带 notice", () => {
  it("outline / section / search 内容正确，且都带 GB18030 notice", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.gbk });
    expect(outline.error).toBeUndefined();
    expect(outlineText(outline)).toContain("标题");
    expect(hasNotice(outline, "decoded as GB18030")).toBe(true);
    expect(hasNotice(outline, "chardet")).toBe(true);
    // DESIGN 20261118：默认 off，GBK 按 GB18030 解码 ⇒ file_meta.encoding 小写为 gb18030，且与 notice 不矛盾
    expect(fileMetaEncoding(outline)).toBe("gb18030");

    const section = await call(client, "smart_read_section", {
      path: DOCS.gbk,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(section.error).toBeUndefined();
    expect(sectionContent(section)).toContain("中文内容测试");
    expect(hasNotice(section, "decoded as GB18030")).toBe(true);

    const search = await call(client, "smart_read_search", { path: DOCS.gbk, query: "中文" });
    expect(search.error).toBeUndefined();
    expect(searchHits(search)).toBeGreaterThan(0);
    expect(hasNotice(search, "decoded as GB18030")).toBe(true);
  });
});

describe("Big5 / Shift-JIS 默认（off）：GB18030 解（语义错）但如实提示选配", () => {
  it("Big5 默认走 GB18030，notice 提示可安装 chardet", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.big5 });
    expect(outline.error).toBeUndefined();
    expect(hasNotice(outline, "decoded as GB18030")).toBe(true);
    expect(hasNotice(outline, "install the optional chardet package")).toBe(true);
    // 默认 off 下 Big5 也是按 GB18030 解码，encoding 如实反映解码实际采用的编码
    expect(fileMetaEncoding(outline)).toBe("gb18030");
  });

  it("Shift-JIS 默认走 GB18030，notice 提示选配", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.sjis });
    expect(outline.error).toBeUndefined();
    expect(hasNotice(outline, "decoded as GB18030")).toBe(true);
  });
});

describe("假探针 + encodingDetector=auto：按检测编码正确解码并带编码与置信度", () => {
  it("Big5 检测正确解出繁体正文", async () => {
    const { client } = await setup(AUTO_CONFIG, fakeDetector("Big5", 0.99));
    const outline = await call(client, "smart_read_outline", { path: DOCS.big5 });
    expect(outlineText(outline)).toContain("標題");
    // 假探针 Big5 可信 + 高置信 ⇒ 按 Big5 解码，encoding 小写为 big5
    expect(fileMetaEncoding(outline)).toBe("big5");
    const section = await call(client, "smart_read_section", {
      path: DOCS.big5,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(sectionContent(section)).toContain("繁體中文測試");
    expect(hasNotice(section, "detected Big5")).toBe(true);
    expect(hasNotice(section, "0.99")).toBe(true);
  });

  it("Shift-JIS 检测正确解出日文正文", async () => {
    const { client } = await setup(AUTO_CONFIG, fakeDetector("Shift_JIS", 0.85));
    const outline = await call(client, "smart_read_outline", { path: DOCS.sjis });
    expect(outlineText(outline)).toContain("見出し");
    expect(fileMetaEncoding(outline)).toBe("shift_jis");
    const section = await call(client, "smart_read_section", {
      path: DOCS.sjis,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(sectionContent(section)).toContain("日本語テスト");
    expect(hasNotice(section, "detected Shift_JIS")).toBe(true);
  });
});

describe("UTF-16（带 BOM）：正确解码且带 notice（不再被判二进制）", () => {
  it("UTF-16LE", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.u16le });
    expect(outline.error).toBeUndefined();
    expect(hasNotice(outline, "File decoded from UTF-16LE")).toBe(true);
    expect(fileMetaEncoding(outline)).toBe("utf-16le");
    const section = await call(client, "smart_read_section", {
      path: DOCS.u16le,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(sectionContent(section)).toContain("Hello world");
  });

  it("UTF-16BE", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.u16be });
    expect(hasNotice(outline, "File decoded from UTF-16BE")).toBe(true);
    expect(fileMetaEncoding(outline)).toBe("utf-16be");
    const section = await call(client, "smart_read_section", {
      path: DOCS.u16be,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(sectionContent(section)).toContain("Hello world");
  });
});

describe("UTF-16 BOM 轻校验（P2-A）：FF FE 后接非 UTF-16 内容 → 业务失败", () => {
  it("解出含 NUL 的文本时业务失败，不返回成功但错的内容", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.u16bad });
    expect(outline.error).toBeDefined();
    expect(outline.error).toContain("UTF-16LE");
    expect(outline.error).toContain("NUL");
    expect(outline.structure_level).toBe("none");
  });
});

describe("UTF-32（可识别但不支持）：业务失败，不返回内容", () => {
  it("UTF-32LE 明确按不支持的编码拒读（不被判二进制、不返回乱码）", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.u32le });
    expect(outline.error).toBeDefined();
    expect(outline.error).toContain("UTF-32LE");
    expect(outline.error).not.toContain("binary");
    expect(outline.structure_level).toBe("none");
    // 三工具一致：section / search 同样业务失败
    const section = await call(client, "smart_read_section", {
      path: DOCS.u32le,
      section_line: 1,
      doc_version: "unverified",
    });
    expect(section.error).toBeDefined();
    const search = await call(client, "smart_read_search", { path: DOCS.u32le, query: "A" });
    expect(search.error).toBeDefined();
  });

  it("UTF-32BE 明确按不支持的编码拒读", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.u32be });
    expect(outline.error).toBeDefined();
    expect(outline.error).toContain("UTF-32BE");
    expect(outline.error).not.toContain("binary");
  });
});

describe("UTF-8 逐字节一致且无编码 notice", () => {
  it("三工具内容原样，无 UTF-16/GB18030/decoded 类 notice", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.utf8 });
    expect(outlineText(outline)).toContain("Hello");
    // 恒定出现：UTF-8 文件也有 encoding 字段，值为小写 utf-8
    expect(fileMetaEncoding(outline)).toBe("utf-8");
    const section = await call(client, "smart_read_section", {
      path: DOCS.utf8,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(sectionContent(section)).toContain("World");
    for (const e of [outline, section]) {
      expect(notices(e).some((n) => /decoded|GB18030|UTF-16/.test(n))).toBe(false);
    }
  });
});

describe("严格 UTF-8 与 GB18030 都失败：三工具业务失败", () => {
  it("outline / section / search 都回 error，不返回乱码", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.bad });
    expect(outline.error).toBeDefined();
    expect(outline.error).toContain("GB18030");
    expect(outline.structure_level).toBe("none");

    const section = await call(client, "smart_read_section", {
      path: DOCS.bad,
      section_line: 1,
      doc_version: "unverified",
    });
    expect(section.error).toBeDefined();

    const search = await call(client, "smart_read_search", { path: DOCS.bad, query: "x" });
    expect(search.error).toBeDefined();
  });
});

describe("encodingDetector=chardet 但未安装：回退 GB18030 仍正确解（warning 在启动侧）", () => {
  it("GBK 仍按 GB18030 正确解码，notice 提示可启用", async () => {
    // 显式 chardet 但 Runtime 未回填探测器（等价启动时 chardet 不可用、回退默认）
    const { client } = await setup(CHARDET_CONFIG, null);
    const outline = await call(client, "smart_read_outline", { path: DOCS.gbk });
    expect(outline.error).toBeUndefined();
    expect(outlineText(outline)).toContain("标题");
    expect(hasNotice(outline, "install the optional chardet package")).toBe(true);
    expect(fileMetaEncoding(outline)).toBe("gb18030");
  });
});

describe("DESIGN 20261118：encoding 只进 outline 的 file_meta，section/search payload 键集不变", () => {
  it("outline 恒有 file_meta.encoding；section/search 顶层 payload 无 encoding", async () => {
    const { client } = await setup(ABSENT_CONFIG);
    const outline = await call(client, "smart_read_outline", { path: DOCS.utf8 });
    const fileMeta = (outline.payload as { file_meta: Record<string, unknown> }).file_meta;
    expect("encoding" in fileMeta).toBe(true);
    expect(fileMeta.encoding).toBe("utf-8");

    const section = await call(client, "smart_read_section", {
      path: DOCS.utf8,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(section.error).toBeUndefined();
    expect("encoding" in (section.payload as Record<string, unknown>)).toBe(false);
    expect("file_meta" in (section.payload as Record<string, unknown>)).toBe(false);

    const search = await call(client, "smart_read_search", { path: DOCS.utf8, query: "Hello" });
    expect(search.error).toBeUndefined();
    expect("encoding" in (search.payload as Record<string, unknown>)).toBe(false);
    expect("file_meta" in (search.payload as Record<string, unknown>)).toBe(false);
  });
});
