/**
 * DESIGN 20261121：outline 的 file_meta 增加 char_count（码点数）与 line_count（总行数）。
 *
 * 钉住五条产品级判据：
 * 1. UTF-8 文档：char_count = 该文档 Unicode 码点数（for...of 计）；line_count = 总行数。
 * 2. 同一内容分别以 UTF-8 与 UTF-16LE（带 BOM）存盘：char_count 相等、size_bytes 不等
 *    —— 证明「码点数与编码无关、字节数与编码相关」。Node 无内置 GBK 编码器，故用 UTF-16 对照法
 *    （DESIGN §五/任务书允许的替代）。IMPL 写明用了哪种对照。
 * 3. 含 emoji 文档：char_count 按码点（emoji 记 1，不因 UTF-16 代理对记 2）。
 * 4. line_count 与行号坐标系一致：最大合法行号 = line_count；越界错误的「N lines total」与它同值。
 * 5. 默认响应体积只小增、不破 40KB 预算；且只作用于 outline 的 file_meta（section/search 不加）。
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Runtime } from "../../src/runtime.js";
import { createSmartReadServer } from "../../src/server.js";
import { CONFIG } from "../../src/config.js";
import type { Envelope, ToolName } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/outline-file-meta-counts/", import.meta.url));
const UTF8_DOC = join(TMP, "utf8.md");
const UTF16_DOC = join(TMP, "utf16.md");
const EMOJI_DOC = join(TMP, "emoji.md");
const COORD_DOC = join(TMP, "coord.md");

/**
 * 同一内容对照样本：以汉字为主（UTF-8 3 字节/字），少量 ASCII 结构（`#`、空格、换行）。
 * UTF-8 存法与 UTF-16LE 存法的字节数差距达数十字节，可稳定复现 size_bytes 不等。
 */
const SAME_CONTENT = `# 中文\n\n${"中".repeat(100)}\n`;

interface FileMeta {
  path: string;
  format: string;
  encoding: string;
  char_count: number;
  line_count: number;
  size_bytes: number;
}

function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "outline-file-meta-counts-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  return Promise.all([server.connect(serverTransport), client.connect(clientTransport)]).then(() => client);
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((item) => item.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const fileMeta = (e: Envelope): FileMeta => (e.payload as { file_meta: FileMeta }).file_meta;

/** UTF-16LE 带 BOM 写盘（Node 无内置 GBK 编码器，用 UTF-16 作编码对照）。 */
function writeUtf16leWithBom(path: string, text: string): void {
  const bom = Buffer.from([0xff, 0xfe]);
  writeFileSync(path, Buffer.concat([bom, Buffer.from(text, "utf16le")]));
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(UTF8_DOC, SAME_CONTENT, "utf8");
  writeUtf16leWithBom(UTF16_DOC, SAME_CONTENT);
  writeFileSync(EMOJI_DOC, "# Emoji 标题\n\n火箭🚀与笑脸😀混排正文。\n", "utf8");
  // 末行是标题且不带尾换行 ⇒ line_count = 5：行 5 合法，行 6 越界
  writeFileSync(COORD_DOC, "# 文档标题\n概述一行\n## 第一节\n内容甲\n## 第二节", "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("UTF-8 文档：char_count = 码点数、line_count = 总行数", () => {
  it("char_count 等于解码正文的 Unicode 码点数，line_count 等于总行数，size_bytes 仍是磁盘字节", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: UTF8_DOC });
    expect(outline.error).toBeUndefined();
    const meta = fileMeta(outline);
    expect(meta.char_count).toBe(Array.from(SAME_CONTENT).length);
    expect(meta.line_count).toBe(SAME_CONTENT.split("\n").length);
    // size_bytes 语义不变：仍是 stat 的真实磁盘字节
    expect(meta.size_bytes).toBe(statSync(UTF8_DOC).size);
    // 字段齐全且类型正确
    expect(typeof meta.char_count).toBe("number");
    expect(typeof meta.line_count).toBe("number");
  });
});

describe("编码无关性：同一内容 UTF-8 vs UTF-16LE(带 BOM)", () => {
  it("char_count 相等（码点与编码无关），size_bytes 不等（字节随编码变）", async () => {
    const client = await setup();
    const a = fileMeta(await call(client, "smart_read_outline", { path: UTF8_DOC }));
    const b = fileMeta(await call(client, "smart_read_outline", { path: UTF16_DOC }));
    // 同一份内容 ⇒ 码点数必相等
    expect(a.char_count).toBe(b.char_count);
    expect(a.char_count).toBe(Array.from(SAME_CONTENT).length);
    // 两种存法字节数不同（UTF-8 汉字 3 字节 / UTF-16LE 2 字节 + BOM，差距数十字节可稳定复现）
    expect(a.size_bytes).not.toBe(b.size_bytes);
    // 各自的 size_bytes 各自对应其磁盘真值
    expect(a.size_bytes).toBe(statSync(UTF8_DOC).size);
    expect(b.size_bytes).toBe(statSync(UTF16_DOC).size);
    // 编码确实被识别为两种不同编码（旁证：不是同一份字节被读两遍）
    expect(a.encoding).toBe("utf-8");
    expect(b.encoding).toBe("utf-16le");
  });
});

describe("含 emoji 文档：char_count 按码点计", () => {
  it("emoji 记 1 个码点，不因 UTF-16 代理对记 2", async () => {
    const content = "# Emoji 标题\n\n火箭🚀与笑脸😀混排正文。\n";
    const client = await setup();
    const meta = fileMeta(await call(client, "smart_read_outline", { path: EMOJI_DOC }));
    expect(meta.char_count).toBe(Array.from(content).length);
    // 两个 emoji 各占 2 个 UTF-16 码元 ⇒ 字符串 .length 比码点数多 2
    expect(meta.char_count).toBe(content.length - 2);
    expect(content.length).toBeGreaterThan(meta.char_count);
  });
});

describe("line_count 与行号坐标一致（最大合法行号 = line_count）", () => {
  it("末行标题可用 line_count 定位；line_count+1 越界且错误文案的总行数与它同值", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: COORD_DOC });
    const meta = fileMeta(outline);
    expect(meta.line_count).toBe(SAME_LINE_COUNT());
    // 最大合法行号 = line_count：用 line_count 定位最后一节应成功
    const last = await call(client, "smart_read_section", {
      path: COORD_DOC,
      section_line: meta.line_count,
      doc_version: outline.doc_version,
    });
    expect(last.error).toBeUndefined();
    // line_count + 1 越界，错误文案里的「N lines total」必须等于 line_count
    const over = await call(client, "smart_read_section", {
      path: COORD_DOC,
      section_line: meta.line_count + 1,
      doc_version: outline.doc_version,
    });
    expect(over.error).toBeTruthy();
    expect(over.error).toContain(`${meta.line_count} lines total`);
  });
});

function SAME_LINE_COUNT(): number {
  return "# 文档标题\n概述一行\n## 第一节\n内容甲\n## 第二节".split("\n").length;
}

describe("默认响应体积小增不破预算；只作用于 outline 的 file_meta", () => {
  it("outline 的 payload_bytes = payload JSON 字节数，且远小于 40KB 主闸", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: UTF8_DOC });
    const expected = Buffer.byteLength(JSON.stringify(outline.payload ?? null), "utf8");
    expect(outline.payload_bytes).toBe(expected);
    expect(outline.payload_bytes).toBeLessThan(CONFIG.outlineWindowMaxBytes);
  });

  it("section/search payload 不含 file_meta，也不含 char_count/line_count", async () => {
    const client = await setup();
    const outline = await call(client, "smart_read_outline", { path: UTF8_DOC });
    const section = await call(client, "smart_read_section", {
      path: UTF8_DOC,
      section_line: 1,
      doc_version: outline.doc_version,
    });
    expect(section.error).toBeUndefined();
    expect(section.payload).not.toHaveProperty("file_meta");
    expect(section.payload).not.toHaveProperty("char_count");
    expect(section.payload).not.toHaveProperty("line_count");

    const search = await call(client, "smart_read_search", { path: UTF8_DOC, query: "中" });
    expect(search.error).toBeUndefined();
    expect(search.payload).not.toHaveProperty("file_meta");
    expect(search.payload).not.toHaveProperty("char_count");
    expect(search.payload).not.toHaveProperty("line_count");
  });
});
