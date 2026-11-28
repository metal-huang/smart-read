/**
 * 平铺超长节段落线索菜单（2026-11-18 DESIGN 方案乙）验收。
 *
 * 覆盖：触发/不触发、采样封顶、四信号源优先级、clue 码位截断与逐字摘录、菜单自身字节闸、
 * 非摘要 notice、默认（未截断/有子节）响应不含 paragraph_map 的回归钉。
 * 路由层直调 handleOutline/handleSection（与 dual-gate-budget 同款），另用 buildParagraphMap 直测信号源。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../../src/runtime.js";
import { handleOutline, handleSection } from "../../src/router.js";
import { CONFIG } from "../../src/config.js";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { readSection } from "../../src/pipeline/sectionReader.js";
import { buildParagraphMap } from "../../src/pipeline/paragraphMap.js";
import { createIcuTokenizer } from "../../src/util/text/wordTokenizer.js";
import type { Envelope, ParagraphMap } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/paragraph-map/", import.meta.url));
const FLAT = join(TMP, "flat.md");
const WITH_CHILD = join(TMP, "with-child.md");
const SHORT_CLUES = join(TMP, "short-clues.md");
const LONG_CLUES = join(TMP, "long-clues.md");
const SMALL = join(TMP, "small.md");

const tok = createIcuTokenizer();

interface SectionPayload {
  content: string;
  content_bytes: number;
  truncated: boolean;
  next_content_offset: number | null;
  children: Array<{ line: number; title: string }>;
  paragraph_map?: ParagraphMap;
}

let rt: Runtime;
const versions = new Map<string, string>();

async function open(path: string): Promise<string> {
  const ov = await handleOutline({ path }, rt);
  const stamp = ov.doc_version!;
  versions.set(path, stamp);
  return stamp;
}

async function section(
  path: string,
  args: Record<string, unknown> = {},
): Promise<{ envelope: Envelope; payload: SectionPayload; bytes: number }> {
  const envelope = await handleSection({ path, section_line: 1, doc_version: versions.get(path)!, ...args }, rt);
  return {
    envelope,
    payload: envelope.payload as SectionPayload,
    bytes: Buffer.byteLength(JSON.stringify(envelope), "utf8"),
  };
}

/** 逐字断言：clue 去掉可见省略标记后的前缀必须是源文本的连续子串 */
function assertVerbatim(clue: string, source: string): void {
  const base = clue.replace(/…（省 \d+ 字）$/u, "");
  expect(base.length).toBeGreaterThan(0);
  expect(source.includes(base)).toBe(true);
}

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  // 平铺超长节：40 段 × 约 720B ⇒ 直接内容远超 18000B 字节闸；首句超 20 码位 ⇒ clue 被截断
  writeFileSync(
    FLAT,
    `# 平铺长节\n\n${Array.from({ length: 40 }, (_, i) => `第 ${i} 段：${"内容".repeat(120)}。`).join("\n\n")}\n`,
    "utf8",
  );
  // 有子节的超长节：直接内容超预算，但存在真子节 ⇒ 靠 children 导航，不发 paragraph_map
  writeFileSync(WITH_CHILD, `# 根\n\n${"填充正文".repeat(4800)}\n\n## 子节\n\n子节正文。\n`, "utf8");
  // >20 段、每段 ≥40B、但首句很短 ⇒ 20 条短 clue 装得下（不触发字节降采样）⇒ sampled 恰为 20
  writeFileSync(
    SHORT_CLUES,
    `# 多段\n\n${Array.from({ length: 30 }, (_, i) => `短句${i}。${"填充说明文字".repeat(45)}`).join("\n\n")}\n`,
    "utf8",
  );
  // 20+ 段、每段带长 bold 短语 ⇒ clue 长，20 条装不下 2KB ⇒ 必须降采样到 <20，且菜单仍 ≤ 闸
  writeFileSync(
    LONG_CLUES,
    `# 长线索\n\n${Array.from(
      { length: 30 },
      (_, i) => `**${"超长加粗线索短语".repeat(3)}${i}** 第 ${i} 段正文。${"填充".repeat(120)}`,
    ).join("\n\n")}\n`,
    "utf8",
  );
  writeFileSync(SMALL, "# 小节\n\n短正文一句话。\n", "utf8");

  rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
  for (const path of [FLAT, WITH_CHILD, SHORT_CLUES, LONG_CLUES, SMALL]) {
    // eslint-disable-next-line no-await-in-loop -- 逐份登记版本戳
    await open(path);
  }
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("触发与结构", () => {
  it("平铺超长节截断：响应含 paragraph_map，每段有 start_line/size_bytes/clue，且整响应 ≤ 40KB", async () => {
    const { payload, envelope, bytes } = await section(FLAT);
    expect(payload.truncated).toBe(true);
    expect(envelope.error).toBeUndefined();
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const map = payload.paragraph_map!;
    expect(map).toBeDefined();
    expect(map.total_paragraphs).toBe(40);
    expect(map.sampled).toBe(map.paragraphs.length);
    expect(map.sampled).toBeLessThanOrEqual(CONFIG.paragraphMapMaxSamples);
    for (const entry of map.paragraphs) {
      expect(Number.isInteger(entry.start_line)).toBe(true);
      expect(entry.start_line).toBeGreaterThanOrEqual(2);
      expect(entry.size_bytes).toBeGreaterThanOrEqual(CONFIG.paragraphMapMinParagraphBytes);
      expect(typeof entry.clue).toBe("string");
      expect(entry.clue.length).toBeGreaterThan(0);
    }
    // 防误读 notice：说明 clue 是逐字片段、非摘要
    expect(
      envelope.notices?.some((n) => n.includes("paragraph_map") && n.includes("NOT summaries") && n.includes("bold")),
    ).toBe(true);
  });

  it("有子节的超长节：不发 paragraph_map（靠 children 导航）", async () => {
    const { payload } = await section(WITH_CHILD, { depth: 0 });
    expect(payload.truncated).toBe(true);
    expect(payload.children.length).toBeGreaterThan(0);
    expect("paragraph_map" in payload).toBe(false);
  });

  it("段落 >20：均匀采样 20 条、sampled/total_paragraphs 正确，且保首尾", async () => {
    const { payload } = await section(SHORT_CLUES);
    const map = payload.paragraph_map!;
    expect(map.total_paragraphs).toBe(30);
    expect(map.sampled).toBe(CONFIG.paragraphMapMaxSamples);
    expect(map.paragraphs).toHaveLength(CONFIG.paragraphMapMaxSamples);
    expect(Buffer.byteLength(JSON.stringify(map), "utf8")).toBeLessThanOrEqual(CONFIG.paragraphMapMaxBytes);
    // 保首尾：第一条是 section 首段（第 3 行），最后一条是第 30 段（第 3 + 29×2 = 61 行）
    const startLines = map.paragraphs.map((p) => p.start_line);
    expect(startLines[0]).toBe(3);
    expect(startLines[startLines.length - 1]).toBe(61);
    expect(startLines.every((n, i) => i === 0 || n > startLines[i - 1])).toBe(true);
  });

  it("菜单计入预算：长 clue 时降采样到 <20 且菜单 JSON ≤ 2KB，整响应仍 ≤ 40KB（不顶穿）", async () => {
    const { payload, bytes } = await section(LONG_CLUES);
    const map = payload.paragraph_map!;
    expect(map.total_paragraphs).toBe(30);
    expect(map.sampled).toBeLessThan(CONFIG.paragraphMapMaxSamples);
    expect(Buffer.byteLength(JSON.stringify(map), "utf8")).toBeLessThanOrEqual(CONFIG.paragraphMapMaxBytes);
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
  });
});

describe("默认（未截断 / 有子节）响应不含 paragraph_map（回归钉）", () => {
  it("未截断的叶子节：payload 与 readSection 直接产物逐字段一致，不含 paragraph_map", async () => {
    const { payload } = await section(SMALL);
    expect(payload.truncated).toBe(false);
    expect("paragraph_map" in payload).toBe(false);
    // readSection 直产物的 wire 形态 = 路由 payload（默认路径不经任何菜单加工）
    const source = readFileSync(SMALL, "utf8");
    const parsed = parseStructure(source);
    const { roots, index } = indexSections(parsed);
    const direct = readSection(roots[0], index, source, buildLineStarts(source), 0, undefined).payload;
    expect(JSON.parse(JSON.stringify(payload))).toEqual(JSON.parse(JSON.stringify(direct)));
  });
});

describe("四信号源优先级（buildParagraphMap 直测）", () => {
  const src = [
    "# 标题",
    "",
    "**重试策略采用指数退避** 是本段重点。",
    "",
    "参见 [官方文档指南](https://example.com/doc) 的说明。",
    "",
    "这是一段没有任何强调的普通说明文字。",
    "",
    "策略 缓存 策略 退避 策略 缓存 策略 缓存 策略 缓存 策略 退避",
    "",
  ].join("\n");
  const pm = buildParagraphMap(
    src,
    buildLineStarts(src),
    {
      startLine: 1,
      endLine: src.split("\n").length,
      tokenizer: tok,
    },
    parseStructure(src).paragraphs,
  )!;

  it("① strong 优先：加粗短语逐字选用", () => {
    expect(pm.paragraphs[0].clue).toBe("重试策略采用指数退避");
  });

  it("② link 次之：无强调时取链接锚文本", () => {
    expect(pm.paragraphs[1].clue).toBe("官方文档指南");
  });

  it("③ 首句兜底：无强调无链接的普通段落取首句", () => {
    expect(pm.paragraphs[2].clue).toBe("这是一段没有任何强调的普通说明文字");
  });

  it("④ 词频 top 词末位兜底：无句末标点的关键词段取高频词", () => {
    expect(pm.paragraphs[3].clue).toBe("策略");
  });

  it("全部 clue 都是源文本逐字片段", () => {
    for (const p of pm.paragraphs) assertVerbatim(p.clue, src);
  });
});

describe("clue 码位封顶：词边界截断 + 可见省略 + 标省字数，且逐字", () => {
  const boldText = "超长加粗线索短语".repeat(3); // 24 码位 > 20
  const src = ["# 标题", "", `**${boldText}** 正文。`, ""].join("\n");
  const pm = buildParagraphMap(
    src,
    buildLineStarts(src),
    {
      startLine: 1,
      endLine: src.split("\n").length,
      tokenizer: tok,
    },
    parseStructure(src).paragraphs,
  )!;
  const clue = pm.paragraphs[0].clue;

  it("超 20 码位时带可见省略与省略字数标记", () => {
    expect(clue).toMatch(/…（省 \d+ 字）$/u);
  });

  it("摘录部分 ≤ clue 码位上限且是源文本逐字片段", () => {
    const base = clue.replace(/…（省 \d+ 字）$/u, "");
    expect(Array.from(base).length).toBeLessThanOrEqual(CONFIG.paragraphMapClueMaxChars);
    assertVerbatim(clue, src);
  });

  it("省略字数 = 原文码位数 − 保留码位数", () => {
    const base = clue.replace(/…（省 \d+ 字）$/u, "");
    const omitted = Number(/…（省 (\d+) 字）$/u.exec(clue)![1]);
    expect(omitted).toBe(Array.from(boldText).length - Array.from(base).length);
  });
});

describe("词频兜底遇 İ（U+0130 小写展开变长）不错位", () => {
  // İ 小写为 "i"+U+0307（2 码元），raw.toLowerCase() 与 raw 下标错位；旧实现直接按小写下标切片会产出
  // "tanbul " 这类词中断片。修复后逐候选校验切片小写后等于候选词，错位即跳下一候选/回落，输出仍是连续子串。
  const src = ["# 标题", "", "İstanbul 缓存 İstanbul 策略 İstanbul 退避 İstanbul 网关", ""].join("\n");
  const pm = buildParagraphMap(
    src,
    buildLineStarts(src),
    { startLine: 1, endLine: src.split("\n").length, tokenizer: tok },
    parseStructure(src).paragraphs,
  )!;
  const clue = pm.paragraphs[0].clue;

  it("clue 不是错位碎片，且是源段连续子串", () => {
    expect(clue.startsWith("tanbul")).toBe(false);
    assertVerbatim(clue, src);
  });

  it("回落取该段原文前缀（以 İstanbul 起头）而非词中断片", () => {
    const base = clue.replace(/…（省 \d+ 字）$/u, "");
    expect(base.startsWith("İstanbul")).toBe(true);
    expect(src.includes(base)).toBe(true);
  });
});
