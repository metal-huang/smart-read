/**
 * B1-1 最终整响应硬闸：所有出口（含锚定 notice、版本 notice 与工具兜底重建）走同一个最终闸。
 * 基线缺陷：outline/search 在 handler 内先量后由 withLoadedDoc 追加路径 notice；section 失败分支
 * 在预算检查外再追加 notice；兜底后均不复测，整份 JSON 可越过 40KB。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../../src/runtime.js";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { CONFIG } from "../../src/config.js";
import { UNVERIFIED_VERSION_NOTICE } from "../../src/envelope.js";
import type { PathAnchor } from "../../src/roots.js";

const TMP = fileURLToPath(new URL("../.tmp/final-response-gate/", import.meta.url));
const SIMPLE = join(TMP, "simple.md");
const WIDE = join(TMP, "wide-outline.md");
const SEARCH_DOC = join(TMP, "search.md");
const HUGE_FM = join(TMP, "huge-frontmatter.md");

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const noisyAnchor = (note: string): PathAnchor => ({
  resolvePath: (raw: string) => Promise.resolve({ ok: true, absPath: raw, notice: note }),
});
/** 按当前工作目录路径长度动态算填充，避免测试因检出目录路径长短不同而在 40KB 边缘漂移。 */
const anchorJustOverflowing = (
  baselineEnvelope: unknown,
  maxBytes: number,
  overflowBy: number,
  ch: string,
): PathAnchor => noisyAnchor(ch.repeat(Math.max(1, maxBytes - bytes(baselineEnvelope) + overflowBy)));

let rt: Runtime;
beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(SIMPLE, "# Root\n\nDirect paragraph.\n\n## Child\n\nChild text.\n", "utf8");
  writeFileSync(
    WIDE,
    ["# Root", ...Array.from({ length: 80 }, (_, i) => `## Section ${i} ${"title".repeat(8)}\n\nbody ${i}`)].join("\n"),
    "utf8",
  );
  writeFileSync(
    SEARCH_DOC,
    `# Search ${"section_anchor ".repeat(8)}\n\n${Array.from({ length: 120 }, (_, i) => `needle line ${i} ${"context ".repeat(26)}`).join("\n\n")}\n`,
    "utf8",
  );
  const payload = "\\\\".repeat(1800);
  const rows = Array.from({ length: 18 }, (_, i) => `key_${i}: "${payload}"`).join("\n");
  writeFileSync(HUGE_FM, `---\n${rows}\n---\n# Huge frontmatter\n\nbody\n`, "utf8");
  rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("B1-1 最终交付闸（notice 追加后、整份 envelope JSON 字节）", () => {
  it("outline：超大路径 notice 挤光目录空间 → 结构化降级丢掉目录/原文，游标回到本窗且不越 40KB", async () => {
    const base = await handleOutline({ path: WIDE }, rt);
    const baseOutlineBytes = Buffer.byteLength(
      (base.payload as { structure: { outline: string } }).structure.outline,
      "utf8",
    );
    const emptyEnvelopeBytes = bytes(base) - baseOutlineBytes;
    const anchor = noisyAnchor("x".repeat(Math.max(1, CONFIG.outlineWindowMaxBytes - emptyEnvelopeBytes - 400)));
    const envelope = await handleOutline({ path: WIDE }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toBeUndefined();
    expect(envelope.doc_version).toBeDefined();
    expect(envelope.notices?.some((n) => n.includes("outline text omitted"))).toBe(true);
    expect((envelope.payload as { structure?: { outline?: unknown } }).structure?.outline).toBe("");
    const structure = (
      envelope.payload as {
        structure: { truncated: boolean; next_outline_from_line: number | null; remaining_entries: number };
      }
    ).structure;
    expect(structure.truncated).toBe(true);
    expect(structure.next_outline_from_line).toBe(1);
    expect(structure.remaining_entries).toBeGreaterThan(0);
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("search：超大路径 notice 连 1 条命中也装不下 → 只给统计，不回带会越界的命中文本", async () => {
    const oneHit = await handleSearch({ path: SEARCH_DOC, query: "needle", limit: 1 }, rt);
    const anchor = anchorJustOverflowing(oneHit, CONFIG.searchResponseMaxBytes, 60, "y");
    const envelope = await handleSearch({ path: SEARCH_DOC, query: "needle", limit: 100 }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.searchResponseMaxBytes);
    expect(envelope.error).toBeUndefined();
    expect(envelope.notices?.some((n) => n.includes("only hit statistics are returned"))).toBe(true);
    const payload = envelope.payload as { results: string; shown_hits: number; total_hits: number; truncated: boolean };
    expect(payload.results).toBe("");
    expect(payload.shown_hits).toBe(0);
    expect(payload.total_hits).toBeGreaterThanOrEqual(120);
    expect(payload.truncated).toBe(true);
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("search：原候选仅 1 条未截断但连 1 条也装不下 → truncated 翻转 true 且不混入矛盾裁剪诊断", async () => {
    const singleLong = join(TMP, "single-long-hit.md");
    const pad = (tag: string) => Array.from({ length: 4 }, (_, i) => `${tag}${i} ${"x".repeat(160)}`).join("\n");
    writeFileSync(
      singleLong,
      `# Single ${"section_anchor ".repeat(8)}\n\n${pad("before")}\nmatch_target ${"detail ".repeat(32)}\n${pad("after")}\n`,
      "utf8",
    );
    const minOneHit = await handleSearch({ path: singleLong, query: "match_target", context: 0 }, rt);
    const anchor = anchorJustOverflowing(minOneHit, CONFIG.searchResponseMaxBytes, 60, "y");
    const envelope = await handleSearch({ path: singleLong, query: "match_target", context: 4 }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.searchResponseMaxBytes);
    expect(envelope.error).toBeUndefined();
    const payload = envelope.payload as {
      results: string;
      shown_hits: number;
      total_hits: number;
      truncated: boolean;
      context_delivered: { requested: number; lines: number; trimmed: boolean };
    };
    expect(payload.total_hits).toBe(1);
    expect(payload.shown_hits).toBe(0);
    expect(payload.results).toBe("");
    expect(payload.truncated).toBe(true);
    expect(payload.context_delivered).toEqual({ requested: 4, lines: 0, trimmed: true });
    const allNotices = (envelope.notices ?? []).join("\n");
    expect(allNotices).toContain("only hit statistics are returned");
    expect(allNotices).not.toContain("hit lines and anchors are preserved");
    expect(allNotices).not.toContain("Raise limit");
    expect(allNotices).not.toContain("fit only the first 0");
    expect(Object.isFrozen(envelope)).toBe(true);
  });
});

describe("B1-1 最终交付闸：section / frontmatter / 最小回退与正常样本", () => {
  it("section：已记录的业务失败追加 notice 后越界 → 最终最小失败仍不越界且保留版本与档位", async () => {
    const ov = await handleOutline({ path: SIMPLE }, rt);
    const anchor = noisyAnchor("z".repeat(CONFIG.outlineWindowMaxBytes - 100));
    const envelope = await handleSection(
      { path: SIMPLE, section_line: 1, doc_version: ov.doc_version!, start_from_line: 9999 },
      rt,
      anchor,
    );
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toContain("whole-response budget");
    expect(envelope.doc_version).toBe(ov.doc_version);
    expect(envelope.structure_level).toBe("full");
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("超大 frontmatter 的高转义字段会被截短并标注省略量，目录照常返回且不越 40KB", async () => {
    const envelope = await handleOutline({ path: HUGE_FM, frontmatter_raw: true }, rt);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toBeUndefined();
    const payload = envelope.payload as {
      frontmatter: { fields: Record<string, string>; fields_omitted_chars?: number; fields_omitted_count?: number };
      structure: { outline: string };
    };
    expect(payload.structure.outline).toContain("# Huge frontmatter");
    expect(
      (payload.frontmatter.fields_omitted_chars ?? 0) + (payload.frontmatter.fields_omitted_count ?? 0),
    ).toBeGreaterThan(0);
    expect(envelope.notices?.some((n) => n.includes("Frontmatter fields"))).toBe(true);
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("固定路径 notice 超过 40KB 硬闸 → 最终硬闸退回有界的业务失败", async () => {
    const anchor = noisyAnchor("a".repeat(41_000));
    const envelope = await handleOutline({ path: SIMPLE }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toContain("whole-response budget");
    expect(envelope.payload).toBeNull();
    expect(envelope.doc_version).toBeDefined();
    expect(envelope.structure_level).toBe("full");
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("相邻正常样本：三个工具仍交付内容、带版本且经最终闸冻结", async () => {
    const outline = await handleOutline({ path: SIMPLE }, rt);
    expect(outline.error).toBeUndefined();
    expect(bytes(outline)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect((outline.payload as { structure: { outline: string[] } }).structure.outline.length).toBeGreaterThan(0);
    expect(Object.isFrozen(outline)).toBe(true);

    const section = await handleSection({ path: SIMPLE, section_line: 1, doc_version: outline.doc_version! }, rt);
    expect(section.error).toBeUndefined();
    expect(bytes(section)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect((section.payload as { content: string }).content).toContain("Direct paragraph.");
    expect(Object.isFrozen(section)).toBe(true);

    const search = await handleSearch({ path: SIMPLE, query: "paragraph" }, rt);
    expect(search.error).toBeUndefined();
    expect(bytes(search)).toBeLessThanOrEqual(CONFIG.searchResponseMaxBytes);
    expect((search.payload as { shown_hits: number }).shown_hits).toBeGreaterThan(0);
    expect(Object.isFrozen(search)).toBe(true);
  });
});

describe("B1-1 复审回归：公共公告纳入回校、兜底不发空操作与最小失败保必需公告", () => {
  it("P1-01：普通 cwd 公告下大纲分页正常交付并严格推进，不掉入空窗循环", async () => {
    const big = join(TMP, "paged-cwd.md");
    const rows = Array.from({ length: 1200 }, (_, i) => `## Section ${i + 1} ${"alpha ".repeat(4)}\n\nbody ${i + 1}\n`);
    writeFileSync(big, `# Root\n\n${rows.join("\n")}`, "utf8");
    const cwdNote = noisyAnchor(
      "Relative path resolved against server cwd because client provided no roots: /work/paged-cwd.md",
    );
    const first = await handleOutline({ path: big }, rt, cwdNote);
    expect(bytes(first)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(first.error).toBeUndefined();
    const s1 = (
      first.payload as { structure: { outline: string; truncated: boolean; next_outline_from_line: number | null } }
    ).structure;
    expect(s1.outline.length).toBeGreaterThan(0);
    expect(s1.truncated).toBe(true);
    expect(s1.next_outline_from_line).toBeGreaterThan(1);
    const second = await handleOutline(
      { path: big, outline_from_line: s1.next_outline_from_line!, doc_version: first.doc_version! },
      rt,
      cwdNote,
    );
    expect(bytes(second)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const s2 = (second.payload as { structure: { outline: string; next_outline_from_line: number | null } }).structure;
    expect(s2.outline.length).toBeGreaterThan(0);
    expect(s2.next_outline_from_line === null || s2.next_outline_from_line > s1.next_outline_from_line!).toBe(true);
  });

  it("P1-02：普通 cwd 公告下逼近 40KB 的搜索照常交付命中，不误掉统计降级", async () => {
    const bigSearch = join(TMP, "search-cwd.md");
    const body = Array.from(
      { length: 300 },
      (_, i) => `## Sec ${i}\n\nline ${i} buffer_hit ${"text ".repeat(20)}\n`,
    ).join("\n");
    writeFileSync(bigSearch, `# Root\n\n${body}`, "utf8");
    const cwdNote = noisyAnchor(
      "Relative path resolved against server cwd because client provided no roots: /work/search-cwd.md",
    );
    const envelope = await handleSearch({ path: bigSearch, query: "buffer_hit", limit: 100, context: 1 }, rt, cwdNote);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.searchResponseMaxBytes);
    expect(envelope.error).toBeUndefined();
    const payload = envelope.payload as { shown_hits: number; total_hits: number; results: string };
    expect(payload.total_hits).toBe(300);
    expect(payload.shown_hits).toBeGreaterThan(0);
    expect(payload.results.length).toBeGreaterThan(0);
    expect(envelope.notices?.some((n) => n.includes("only hit statistics are returned"))).toBe(false);
  });

  it("P2-05：unverified 触发最小失败时仍保留版本未比对必需公告且不越 40KB", async () => {
    const anchor = noisyAnchor("u".repeat(41_000));
    const envelope = await handleSection({ path: SIMPLE, section_line: 1, doc_version: "unverified" }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toContain("whole-response budget");
    expect(envelope.payload).toBeNull();
    expect(envelope.notices).toContain(UNVERIFIED_VERSION_NOTICE);
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  it("Kimi P2-1：已传 frontmatter_raw=true 被兜底省略原文时，hint 与 notice 均不再建议传 frontmatter_raw=true", async () => {
    const emojiFm = join(TMP, "emoji-fm-fallback.md");
    const extraRaw = Array.from({ length: 40 }, (_, i) => `  - item_${i}_${"r".repeat(60)}`).join("\n");
    writeFileSync(emojiFm, `---\ntitle: ${"😀".repeat(205)}\nitems:\n${extraRaw}\n---\n# Heading\n\nbody\n`, "utf8");
    const withRaw = await handleOutline({ path: emojiFm, frontmatter_raw: true }, rt);
    const withoutRaw = await handleOutline({ path: emojiFm, frontmatter_raw: false }, rt);
    const midpoint = Math.round((bytes(withRaw) + bytes(withoutRaw)) / 2);
    const anchor = noisyAnchor("f".repeat(Math.max(1, CONFIG.outlineWindowMaxBytes - midpoint)));
    const envelope = await handleOutline({ path: emojiFm, frontmatter_raw: true }, rt, anchor);
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toBeUndefined();
    expect(envelope.notices?.some((n) => n.includes("Requested frontmatter raw text was also omitted"))).toBe(true);
    expect((envelope.next_actions_hint ?? []).join("\n")).not.toContain("frontmatter_raw=true");
    expect((envelope.next_actions_hint ?? []).join("\n")).toContain("smart_read_section(section_line=1");
    expect((envelope.notices ?? []).join("\n")).not.toContain("Pass frontmatter_raw=true");
  });
});
