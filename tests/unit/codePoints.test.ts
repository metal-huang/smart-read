import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Linter, type Rule } from "eslint";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cpExceeds, cpLength, takeChars } from "../../src/util/text/codePoints.js";
import { CONFIG } from "../../src/config.js";
import { Runtime } from "../../src/runtime.js";
import { handleOutline } from "../../src/router.js";
import noArrayFromCodepoint from "../../gate/eslint-rules/no-array-from-codepoint.mjs";

const TMP = fileURLToPath(new URL("../.tmp/code-points/", import.meta.url));
const SINGLE_LINE_EMOJI_FM = join(TMP, "single-line-emoji-fm.md");
const HAS_LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const SINGLE_LINE_EMOJI_VALUE = `x${"😀".repeat(2050)}`;
const SINGLE_LINE_FULL_RAW = `blob: ${SINGLE_LINE_EMOJI_VALUE}`;

let rt: Runtime;

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 单行超 4000 UTF-16 码元的 frontmatter：前缀 "blob: x" 占 7 码元，第 4000 位恰好落在高代理上
  writeFileSync(SINGLE_LINE_EMOJI_FM, `---\n${SINGLE_LINE_FULL_RAW}\n---\n# Title\n\nBody.\n`, "utf8");
  rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("code-point primitives", () => {
  it("counts astral characters as one code point and short-circuits", () => {
    expect(cpLength("a🚀b")).toBe(3);
    expect(cpExceeds("a🚀b", 3)).toBe(false);
    expect(cpExceeds("a🚀b", 2)).toBe(true);
    expect(cpExceeds("x".repeat(100), 10)).toBe(true);
    expect(takeChars("a🚀b", 2)).toBe("a🚀");
  });

  it("single-line frontmatter_raw truncation never splits a UTF-16 surrogate pair and preserves omitted invariant", async () => {
    const envelope = await handleOutline({ path: SINGLE_LINE_EMOJI_FM, frontmatter_raw: true }, rt);
    expect(envelope.error).toBeUndefined();
    const fm = (envelope.payload as { frontmatter: { raw: string; raw_omitted_chars: number } }).frontmatter;
    expect(fm.raw).toHaveLength(CONFIG.frontmatterRawCharLimit - 1);
    expect(fm.raw.endsWith("😀")).toBe(true);
    expect(fm.raw.length + fm.raw_omitted_chars).toBe(SINGLE_LINE_FULL_RAW.length);
    expect(HAS_LONE_SURROGATE.test(fm.raw)).toBe(false);
  });
});

describe("smart-read/no-array-from-codepoint ESLint rule", () => {
  const lint = (code: string) => {
    const linter = new Linter({ configType: "flat" });
    return linter.verify(code, [
      {
        plugins: {
          "smart-read": { rules: { "no-array-from-codepoint": noArrayFromCodepoint as unknown as Rule.RuleModule } },
        },
        rules: { "smart-read/no-array-from-codepoint": "error" },
      },
    ]);
  };

  it("rejects Array.from(s).length (1 or 2 args) and prefix slice(0, n).join(''/``) with concrete fix hint", () => {
    const lenMsgs = lint("const n = Array.from(text).length;");
    expect(lenMsgs).toHaveLength(1);
    expect(lenMsgs[0].message).toContain("cpLength");

    const mapLenMsgs = lint("const n = Array.from(text, (c) => c).length;");
    expect(mapLenMsgs).toHaveLength(1);
    expect(mapLenMsgs[0].message).toContain("cpLength");

    const sliceMsgs = lint('const s = Array.from(text).slice(0, 10).join("");');
    expect(sliceMsgs).toHaveLength(1);
    expect(sliceMsgs[0].message).toContain("takeChars");

    const tplSliceMsgs = lint("const s = Array.from(text).slice(0, 10).join(``);");
    expect(tplSliceMsgs).toHaveLength(1);
    expect(tplSliceMsgs[0].message).toContain("takeChars");
  });

  it("allows legitimate Array.from uses including non-prefix slices and mapped slices", () => {
    expect(lint("const xs = Array.from(map.values());")).toEqual([]);
    expect(lint("const chars = Array.from(word);")).toEqual([]);
    expect(lint("const mids = Array.from({ length: 3 }, (_, i) => i);")).toEqual([]);
    expect(lint('const tail = Array.from(text).slice(1, 5).join("");')).toEqual([]);
    expect(lint('const suffix = Array.from(text).slice(-3).join("");')).toEqual([]);
    expect(lint('const copy = Array.from(text).slice().join("");')).toEqual([]);
    expect(lint('const upper = Array.from(text, (c) => c.toUpperCase()).slice(0, 1).join("");')).toEqual([]);
  });
});
