/**
 * DESIGN 20261228：frontmatter 超长字段值截短与省略标注。
 * 覆盖：45KB 单字段（旧反例，目录照常返回）、Emoji 代理对按码点截短不切半、总字节帽与超长键名省略、
 * 恰好 200 码点零截短零额外统计键、以及 raw 未返回 / 已截断 / 已完整三态 recovery 诊断。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../../src/config.js";
import { runCli } from "../../src/cli/main.js";
import { handleOutline } from "../../src/router.js";
import { Runtime } from "../../src/runtime.js";

const TMP = fileURLToPath(new URL("../.tmp/frontmatter-field-bounds/", import.meta.url));
const ABSENT_CONFIG = join(TMP, "absent-config.json");
const BIG_SINGLE = join(TMP, "big-single.md");
const EMOJI_FIELD = join(TMP, "emoji-field.md");
const EXACT_LIMIT = join(TMP, "exact-limit.md");
const LONG_KEY_AND_MANY = join(TMP, "long-key-and-many.md");

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

interface OutlineFrontmatterPayload {
  frontmatter?: {
    fields: Record<string, string>;
    raw?: string;
    raw_omitted_chars: number;
    fields_omitted_chars?: number;
    fields_omitted_count?: number;
  };
  structure: { outline: string };
}

let rt: Runtime;
beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(
    BIG_SINGLE,
    `---\ntitle: ${"x".repeat(45_000)}\nauthor: tester\n---\n# Test\nhello\n## Child\nworld\n`,
    "utf8",
  );
  writeFileSync(EMOJI_FIELD, `---\nsummary: ${"😀".repeat(205)}\n---\n# Emoji\nbody\n`, "utf8");
  writeFileSync(
    EXACT_LIMIT,
    `---\ntitle: ${"a".repeat(CONFIG.frontmatterFieldValueMaxChars)}\n---\n# Exact\nbody\n`,
    "utf8",
  );
  const longKey = "k".repeat(CONFIG.frontmatterFieldKeyMaxChars + 5);
  const escaped = "\\\\".repeat(200);
  const manyRows = Array.from({ length: 18 }, (_, i) => `f_${i}: "${escaped}"`).join("\n");
  writeFileSync(LONG_KEY_AND_MANY, `---\n${longKey}: short\n${manyRows}\n---\n# Many\nbody\n`, "utf8");
  rt = new Runtime({ configPath: ABSENT_CONFIG });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("DESIGN 20261228 frontmatter 字段值截短与省略标注", () => {
  it("45KB 单字段值：目录照常返回、截短后缀标明省略码点数、整响应不越 40KB", async () => {
    const envelope = await handleOutline({ path: BIG_SINGLE }, rt);
    expect(envelope.error).toBeUndefined();
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const payload = envelope.payload as OutlineFrontmatterPayload;
    expect(payload.structure.outline).toContain("# Test");
    expect(payload.structure.outline).toContain("## Child");
    const fm = payload.frontmatter!;
    const expectedOmitted = 45_000 - CONFIG.frontmatterFieldValueMaxChars;
    expect(fm.fields.title).toBe(
      `${"x".repeat(CONFIG.frontmatterFieldValueMaxChars)}...(omitted ${expectedOmitted} code points)`,
    );
    expect(fm.fields.author).toBe("tester");
    expect(fm.fields_omitted_chars).toBe(expectedOmitted);
    expect(fm.fields_omitted_count).toBeUndefined();
    expect(fm.raw).toBeUndefined();
    expect(fm.raw_omitted_chars).toBeGreaterThan(45_000);
    expect(
      envelope.notices?.some(
        (n) =>
          n.includes(`omitted ${expectedOmitted} code points`) &&
          n.includes("Pass frontmatter_raw=true or read line 1 with smart_read_section"),
      ),
    ).toBe(true);
  });

  it("已传 frontmatter_raw=true 且原文仍超 4000 字符时，诊断不再重复建议传 frontmatter_raw=true", async () => {
    const envelope = await handleOutline({ path: BIG_SINGLE, frontmatter_raw: true }, rt);
    expect(envelope.error).toBeUndefined();
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const fmNotice = envelope.notices?.find((n) => n.startsWith("Frontmatter fields truncated"));
    expect(fmNotice).toBeDefined();
    expect(fmNotice).toContain("Read line 1 with smart_read_section for the full verbatim frontmatter");
    expect(fmNotice).not.toContain("Pass frontmatter_raw=true");
  });

  it("Emoji 代理对按码点截短：不切半代理对，且完整原文已交付时如实提示在 raw 中", async () => {
    const envelope = await handleOutline({ path: EMOJI_FIELD, frontmatter_raw: true }, rt);
    expect(envelope.error).toBeUndefined();
    const payload = envelope.payload as OutlineFrontmatterPayload;
    const fm = payload.frontmatter!;
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(fm.fields.summary)).toBe(
      false,
    );
    expect(fm.fields.summary).toBe(`${"😀".repeat(CONFIG.frontmatterFieldValueMaxChars)}...(omitted 5 code points)`);
    expect(fm.fields_omitted_chars).toBe(5);
    expect(fm.raw_omitted_chars).toBe(0);
    const fmNotice = envelope.notices?.find((n) => n.startsWith("Frontmatter fields truncated"));
    expect(fmNotice).toContain("Full verbatim frontmatter is included in payload.frontmatter.raw");
  });

  it("超长键名与高转义多字段：同时写明键名限制与 4096 字节总帽，目录照常返回", async () => {
    const envelope = await handleOutline({ path: LONG_KEY_AND_MANY }, rt);
    expect(envelope.error).toBeUndefined();
    expect(bytes(envelope)).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const payload = envelope.payload as OutlineFrontmatterPayload;
    expect(payload.structure.outline).toContain("# Many");
    const fm = payload.frontmatter!;
    expect(bytes(fm.fields)).toBeLessThanOrEqual(CONFIG.frontmatterFieldsMaxBytes);
    expect(fm.fields_omitted_count).toBeGreaterThan(1);
    expect(Object.keys(fm.fields).every((k) => k.length <= CONFIG.frontmatterFieldKeyMaxChars)).toBe(true);
    const fmNotice = envelope.notices?.find((n) => n.startsWith("Frontmatter fields")) ?? "";
    expect(fmNotice).toContain("120-code-point key limit");
    expect(fmNotice).toContain("4096-byte fields budget");
  });

  it("相邻合法样本：恰好 200 码点不截短、不附加多余统计字段与截短 notice", async () => {
    const envelope = await handleOutline({ path: EXACT_LIMIT }, rt);
    expect(envelope.error).toBeUndefined();
    const payload = envelope.payload as OutlineFrontmatterPayload;
    const fm = payload.frontmatter!;
    expect(fm.fields.title).toBe("a".repeat(CONFIG.frontmatterFieldValueMaxChars));
    expect("fields_omitted_chars" in fm).toBe(false);
    expect("fields_omitted_count" in fm).toBe(false);
    expect(envelope.notices?.some((n) => n.includes("Frontmatter fields"))).toBe(false);
  });
});

describe("DESIGN 20261228 复审回归：省略归因精确性与 CLI stderr 隔离", () => {
  it("仅超长键名：归因于 120 码点键名限制，不误报 4096 字节预算", async () => {
    const keyOnly = join(TMP, "long-key-only.md");
    const longKey = "k".repeat(CONFIG.frontmatterFieldKeyMaxChars + 1);
    writeFileSync(keyOnly, `---\n${longKey}: short\nok: yes\n---\n# KeyOnly\nbody\n`, "utf8");
    const envelope = await handleOutline({ path: keyOnly }, rt);
    expect(envelope.error).toBeUndefined();
    const fm = (envelope.payload as OutlineFrontmatterPayload).frontmatter!;
    expect(fm.fields).toEqual({ ok: "yes" });
    expect(fm.fields_omitted_count).toBe(1);
    expect(fm.fields_omitted_chars).toBeUndefined();
    const fmNotice = envelope.notices?.find((n) => n.startsWith("Frontmatter fields")) ?? "";
    expect(fmNotice).toContain("120-code-point key limit");
    expect(fmNotice).not.toContain("4096-byte fields budget");
  });

  it("仅超 4096 字节预算（无超长键）：只归因于 4096 字节预算，不提键名限制", async () => {
    const budgetOnly = join(TMP, "budget-only.md");
    const escaped = "\\\\".repeat(200);
    const rows = Array.from({ length: 18 }, (_, i) => `b_${i}: "${escaped}"`).join("\n");
    writeFileSync(budgetOnly, `---\n${rows}\n---\n# BudgetOnly\nbody\n`, "utf8");
    const envelope = await handleOutline({ path: budgetOnly }, rt);
    expect(envelope.error).toBeUndefined();
    const fmNotice = envelope.notices?.find((n) => n.startsWith("Frontmatter fields")) ?? "";
    expect(fmNotice).toContain("4096-byte fields budget");
    expect(fmNotice).not.toContain("120-code-point key limit");
  });

  it("CLI outline 遇到超长 frontmatter 字段时不向 stderr 透传 MCP 字段截短诊断", async () => {
    const plain = await runCli({ action: "outline", path: BIG_SINGLE });
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain("# Test");
    expect(plain.stderr).toEqual([]);

    const emojiRun = await runCli({ action: "outline", path: EMOJI_FIELD });
    expect(emojiRun.code).toBe(0);
    expect(emojiRun.stdout).toContain("# Emoji");
    expect(emojiRun.stderr).toEqual([]);
  });
});
