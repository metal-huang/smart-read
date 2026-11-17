/**
 * 阅读成本判据（裁定 34）：outline 首窗的 reading_guide 印出盈亏节数 k*，
 * 让模型直接比较「打算读几节」而不必自己套公式。
 *
 * 断言方式按 DESIGN §5 的验收口径：期望值由公式现算（N×D/(D+N×E) 向下取整、下界 1），
 * 不硬编码魔法数——常量改了公式自动跟上，硬编码会让测试与实现一起漂。
 *
 * 2026-11-14 起无标题（paragraphs）档并入同一套 k* 分档，单位仍是 chunk
 * （DESIGN 20261114_无标题文档引导并入k分档）：k* < 8 建议整读，k* >= 8 才建议先 search 再读块。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";

const TMP = fileURLToPath(new URL("../.tmp/reading-guide/", import.meta.url));
/** 100 节、每节十行：必然落大文档档 */
const LARGE_DOC = join(TMP, "large.md");
/** 4 节、总字节数远小于一次调用的固定开销：必然落小文档档 */
const SMALL_DOC = join(TMP, "small.md");
/** 无标题小散文：N=4 / D≈9.7KB ⇒ k*=2，2026-11-14 起走「太小、整读」档，判据单位是 chunk */
const PROSE_DOC = join(TMP, "prose.md");
/** 无标题大文档：30 个各约 1.6KB 的段落各自独占一组，N=30 / D≈48KB ⇒ k*≈13，越过 8，走 search 定位档 */
const PROSE_LARGE_DOC = join(TMP, "prose-large.md");
/**
 * 无标题 + 目录必分页：1150 个各约 1.6KB 的段落，每段独占一个段落组。
 * 目录条目 ≈ 38KB，越过首窗 40KB 字节闸 ⇒ pagingNote 非空；文件总字节须留在 2MB 默认上限内。
 */
const PROSE_PAGED_DOC = join(TMP, "prose-paged.md");
/** 4100 节：两窗都越过 2000 行的目录次闸，用来验续读窗只留续读提示 */
const PAGED_DOC = join(TMP, "paged.md");
/** 单个极小段落组：k* 落到下界 1，验 chunk 档单数 */
const TINY_PROSE_DOC = join(TMP, "tiny-prose.md");
/** 0 字节：structure_level=none，不参与盈亏判据 */
const EMPTY_DOC = join(TMP, "empty.md");
/** 带 UTF-8 BOM：验判据的分母与响应里的 size_bytes 同源（totalBytes 会剥掉那 3 字节） */
const BOM_DOC = join(TMP, "bom.md");
/** 单节 + 目录必分页：验小文档档与 pagingNote 同时出现时不出现「别翻页」的自相矛盾 */
const SMALL_PAGED_DOC = join(TMP, "small-paged.md");

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  const body = (i: number) =>
    Array.from({ length: 10 }, (_, k) => `第 ${i}-${k} 行正文，用于撑起单节字节数`).join("\n");
  /**
   * 降级块：1600 字中文（≈4800B / 1600 码元）。双闸（9000B / 3000 码元）下两块即超组预算 ⇒ 每块独占一组，
   * chunk 数≈段落数，才能把目录条目堆到足够多。
   */
  const proseBigChunk = (i: number) => `第 ${i} 段：${"散文内容".repeat(400)}`;
  /** 小段落：用于验证大篇幅降级文档在新分块预算下的收敛与首窗容量。 */
  const proseChunk = (i: number) => `第 ${i} 段：${"散文内容".repeat(133)}`;
  writeFileSync(LARGE_DOC, Array.from({ length: 100 }, (_, i) => `## 节 ${i}\n\n${body(i)}\n`).join("\n"), "utf8");
  writeFileSync(SMALL_DOC, Array.from({ length: 4 }, (_, i) => `## 小 ${i}\n\n短。\n`).join("\n"), "utf8");
  writeFileSync(
    PROSE_DOC,
    Array.from({ length: 60 }, (_, i) => `第 ${i} 段散文内容，没有标题。${"填充".repeat(20)}`).join("\n\n"),
    "utf8",
  );
  // 30 个独占块 ⇒ 30 组、D 远大于信封 ⇒ k* 越过 8，走「先 search 定位」档
  writeFileSync(PROSE_LARGE_DOC, Array.from({ length: 30 }, (_, i) => proseBigChunk(i)).join("\n\n"), "utf8");
  // 1150 个小段落：新分块预算下约合成 230 组，首窗远未触 40KB ⇒ 不分页（2026-11-17 分块预算翻三倍后的行为）
  writeFileSync(PROSE_PAGED_DOC, Array.from({ length: 1150 }, (_, i) => proseChunk(i)).join("\n\n"), "utf8");
  writeFileSync(PAGED_DOC, Array.from({ length: 4100 }, (_, i) => `## P${i}\n\nx\n`).join("\n"), "utf8");
  writeFileSync(TINY_PROSE_DOC, "只有一个短段落。", "utf8");
  writeFileSync(EMPTY_DOC, "", "utf8");
  writeFileSync(
    BOM_DOC,
    `${String.fromCharCode(0xfeff)}${Array.from({ length: 20 }, (_, i) => `## B${i}\n\n${body(i)}\n`).join("\n")}`,
    "utf8",
  );
  // 2500 个 4 字节标题行：目录必分页（>2000 行），而总字节只有 10KB ⇒ k* < 8，两个条件同时成立
  writeFileSync(SMALL_PAGED_DOC, Array.from({ length: 2500 }, () => "# a\n").join(""), "utf8");
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "reading-guide-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

interface GuidePayload {
  file_meta: { size_bytes: number };
  structure: { total_sections: number; truncated: boolean; next_outline_from_line: number | null };
  reading_guide: string;
}

/** 与 router.readingGuide 同一条公式，独立写一遍：测试不 import 被测实现，才能发现公式被改坏 */
function expectedBreakEven(payload: GuidePayload): number {
  const n = payload.structure.total_sections;
  const d = payload.file_meta.size_bytes;
  if (n <= 0 || d <= 0) return 1;
  return Math.max(1, Math.floor((n * d) / (d + n * CONFIG.sectionEnvelopeBytes)));
}

/** 成本句独立复写一份：单位 section / chunk，单复数随 k 走。用于「有大纲档逐字不变」的金钉 */
function costSentence(k: number, unit: "section" | "chunk"): string {
  const kb = Math.round((CONFIG.sectionEnvelopeBytes / 1024) * 10) / 10;
  return `Each call here adds about ${kb} KB of metadata before content, so reading more than about ${k} ${unit}${k === 1 ? "" : "s"} of this file costs more than reading it whole.`;
}

/** 有大纲文档两档的期望文案（2026-11-14 前逐字，金钉：本轮不得改动） */
const FULL_TIER_TARGETED =
  "Targeted reading only. To locate content, call smart_read_search first, then copy a chosen outline row (heading or start line) into smart_read_section. For a full read or a general gist, use the built-in file reader instead.";
const FULL_TIER_SMALL =
  "Too small to page through: prefer the built-in file reader, and use this tool only for a specific section you already know by name.";

beforeAll(writeDocs);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("reading_guide 成本判据（裁定 34）", () => {
  it("大文档：印出公式算出的盈亏节数，并指向 search + 目录行下钻", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: LARGE_DOC });
    const payload = opened.payload as GuidePayload;
    const k = expectedBreakEven(payload);

    expect(k).toBeGreaterThanOrEqual(CONFIG.outlineSmallDocThreshold);
    expect(payload.reading_guide).toContain("Targeted reading only.");
    expect(payload.reading_guide).toContain(`about ${k} sections`);
    expect(payload.reading_guide).toContain("smart_read_search");
    expect(payload.reading_guide).toContain(`about ${Math.round((CONFIG.sectionEnvelopeBytes / 1024) * 10) / 10} KB`);
  });

  it("小文档：改走「别翻页、直接读」档，节数用单数", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: SMALL_DOC });
    const payload = opened.payload as GuidePayload;
    const k = expectedBreakEven(payload);

    expect(k).toBeLessThan(CONFIG.outlineSmallDocThreshold);
    expect(payload.reading_guide).toContain("Too small to page through");
    expect(payload.reading_guide).toContain(k === 1 ? "about 1 section of this file" : `about ${k} sections`);
  });

  it("无标题小文档（k* < 8，整读档）：判据单位是 chunk，不印 section 单位", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: PROSE_DOC });
    const payload = opened.payload as GuidePayload;
    const k = expectedBreakEven(payload);

    expect(payload.reading_guide).toContain("No heading structure");
    expect(payload.reading_guide).toContain(`about ${k} chunk${k === 1 ? "" : "s"}`);
    expect(payload.reading_guide).not.toContain("sections of this file");
  });

  it("chunk 档的单复数：k*=1 时不印 1 chunks", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: TINY_PROSE_DOC });
    const payload = opened.payload as GuidePayload;

    expect(expectedBreakEven(payload)).toBe(1);
    expect(payload.reading_guide).toContain("about 1 chunk ");
    expect(payload.reading_guide).not.toContain("1 chunks");
  });

  it("空文件没有可数的节：不发盈亏判据，只说不存在可选章节", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: EMPTY_DOC });

    expect(opened.structure_level).toBe("none");
    expect((opened.payload as GuidePayload).reading_guide).toContain("No sections were extracted");
  });

  it("D 取 file_meta.size_bytes：带 BOM 的文件与响应里的字节数同源", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: BOM_DOC });
    const payload = opened.payload as GuidePayload;

    // totalBytes 会剥掉 3 字节 BOM；判据必须跟同一响应里的 size_bytes 走，否则两个数会打架
    expect(payload.reading_guide).toContain(`about ${expectedBreakEven(payload)} sections`);
  });

  it("小文档档 + 目录已分页：不得同时说「别翻页」又给续读游标", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: SMALL_PAGED_DOC });
    const payload = opened.payload as GuidePayload;

    expect(expectedBreakEven(payload)).toBeLessThan(CONFIG.outlineSmallDocThreshold);
    expect(payload.structure.truncated).toBe(true);
    expect(payload.reading_guide).not.toContain("Too small to page through");
    expect(payload.reading_guide).toContain("individually small");
    expect(payload.reading_guide).toContain("outline entries remain");
  });

  it("旧文案的规模复述已删：不再与 structure/file_meta 重复", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: LARGE_DOC });
    const guide = (opened.payload as GuidePayload).reading_guide;

    expect(guide).not.toContain("sections and is");
    expect(guide).not.toContain("Read progressively with");
  });

  it("续读窗不发成本判据：只留续读提示", async () => {
    const client = await setup();
    const first = await call(client, "smart_read_outline", { path: PAGED_DOC });
    const structure = (first.payload as GuidePayload).structure;
    expect(structure.truncated).toBe(true);

    const next = await call(client, "smart_read_outline", {
      path: PAGED_DOC,
      outline_from_line: structure.next_outline_from_line!,
      doc_version: first.doc_version!,
    });
    const guide = (next.payload as GuidePayload).reading_guide;

    expect(guide).not.toContain("about");
    expect(guide).toContain("outline entries remain");
  });
});

/**
 * 无标题（paragraphs）档并入 k* 分档（2026-11-14 用户拍板改法 A，DESIGN 20261114_无标题文档引导并入k分档）。
 * 契约：两档都必须先说清「目录条目是段落组、不是章节」；成本句单位恒为 chunk；
 * k* < 8 建议整读并把 section 定位成「只读已知那一块」，k* >= 8 才建议先 search 再读匹配块。
 */
describe("无标题档并入 k* 分档（2026-11-14）", () => {
  it("k* < 8：改为建议整读，section 只读已知那一块", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: PROSE_DOC });
    const payload = opened.payload as GuidePayload;
    const k = expectedBreakEven(payload);
    const guide = payload.reading_guide;

    expect(opened.structure_level).toBe("paragraphs");
    expect(k).toBeLessThan(CONFIG.outlineSmallDocThreshold);
    // 与有大纲的小文档档同源：整读优先
    expect(guide).toContain("Too small to page through: prefer the built-in file reader");
    // smart_read_section 只定位到「已知的那一块」，不再引导先 search
    expect(guide).toContain("use smart_read_section only for a specific chunk you already know");
    expect(guide).not.toContain("smart_read_search");
    // 事实陈述仍在：目录条目是段落组，不是章节
    expect(guide).toContain("No heading structure; content is grouped into paragraph chunks");
    // 成本句单位仍是 chunk
    expect(guide).toContain(costSentence(k, "chunk"));
    expect(guide).not.toContain("sections of this file");
  });

  it("k* >= 8：先 search 定位再读匹配块，成本句单位是 chunk", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: PROSE_LARGE_DOC });
    const payload = opened.payload as GuidePayload;
    const k = expectedBreakEven(payload);
    const guide = payload.reading_guide;

    expect(opened.structure_level).toBe("paragraphs");
    expect(k).toBeGreaterThanOrEqual(CONFIG.outlineSmallDocThreshold);
    expect(guide).toContain("Locate with smart_read_search, then read the matching chunk with smart_read_section");
    expect(guide).toContain(costSentence(k, "chunk"));
    expect(guide).not.toContain("Too small to page through");
    // 两档都必须保留段落组事实陈述
    expect(guide).toContain("No heading structure; content is grouped into paragraph chunks");
    expect(guide).not.toContain("sections of this file");
  });

  it("大篇幅降级文档在新分块预算下目录装得下首窗（不再触 40KB 分页）", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: PROSE_PAGED_DOC });
    const payload = opened.payload as GuidePayload;
    const guide = payload.reading_guide;

    expect(opened.structure_level).toBe("paragraphs");
    // 2026-11-17 分块预算翻三倍后，2MB 以内的纯散文目录已装得进首窗，不再分页
    expect(payload.structure.truncated).toBe(false);
    expect(guide).toContain("No heading structure; content is grouped into paragraph chunks");
    expect(guide).not.toContain("outline entries remain");
  });

  it("有大纲文档两档文案逐字未变（含成本句与空格）", async () => {
    const client = await setup();

    const large = (await call(client, "smart_read_outline", { path: LARGE_DOC })).payload as GuidePayload;
    const kLarge = expectedBreakEven(large);
    expect(kLarge).toBeGreaterThanOrEqual(CONFIG.outlineSmallDocThreshold);
    expect(large.reading_guide).toBe(`${FULL_TIER_TARGETED} ${costSentence(kLarge, "section")}`);

    const small = (await call(client, "smart_read_outline", { path: SMALL_DOC })).payload as GuidePayload;
    const kSmall = expectedBreakEven(small);
    expect(kSmall).toBeLessThan(CONFIG.outlineSmallDocThreshold);
    expect(small.reading_guide).toBe(`${FULL_TIER_SMALL} ${costSentence(kSmall, "section")}`);
  });
});
