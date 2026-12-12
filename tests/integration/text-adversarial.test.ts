/**
 * 文本底层陷阱统一对抗测试（Class 4）：
 * 用同一组历史高频踩坑语料（CRLF 换行、Astral 代理对 emoji / CJK 扩展 B、土耳其语 İ U+0130、
 * 中文文件名）端到端验证 outline / section / search / paragraph_map 均不崩溃、不切出孤儿代理对；
 * 并钉死 src/ 下不再保留任何 smart-read/no-regex-markdown 豁免。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { Runtime } from "../../src/runtime.js";
import { stripHeadingHashes } from "../../src/util/text/stripHeadingHashes.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("stripHeadingHashes 与零 no-regex-markdown 豁免不变量", () => {
  it("与旧正则 ^#+\\s* 逐字符等价且零正则", () => {
    expect(stripHeadingHashes("### 标题")).toBe("标题");
    expect(stripHeadingHashes("#\t\t多空白")).toBe("多空白");
    expect(stripHeadingHashes("##   ")).toBe("");
    expect(stripHeadingHashes("Setext 标题")).toBe("Setext 标题");
    expect(stripHeadingHashes("#define 用法")).toBe("define 用法");
  });

  it("src/ 全目录零 smart-read/no-regex-markdown 豁免残留", () => {
    const offenders: string[] = [];
    for (const file of walkTs(join(ROOT, "src"))) {
      const content = readFileSync(file, "utf8");
      if (content.includes("smart-read/no-regex-markdown")) offenders.push(file);
    }
    expect(offenders, `src/ 不应保留 no-regex-markdown 豁免：${offenders.join(", ")}`).toEqual([]);
  });
});

describe("统一文本对抗语料（CRLF + 代理对 + 土耳其语 İ + 中文路径）", () => {
  it("outline / section / start_from_line / search / paragraph_map 均无孤儿代理对与越界", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smart-read-adversarial-"));
    try {
      const docPath = join(dir, "对抗语料_🚀测试.md");
      // 构造超预算平铺节：CRLF 换行 + emoji 代理对 + CJK 扩展 B (𠀀) + 土耳其语 İ (U+0130)
      const paragraphs: string[] = [];
      for (let i = 1; i <= 45; i++) {
        paragraphs.push(`第${i}段 🚀🧪𠀀 İstanbul İSTANBUL 关键线索词${i} ` + "内容填充🚀𠀀".repeat(45));
      }
      const md = ["# 顶层标题 🚀 𠀀", "", "## 平铺超长节 🚀 İstanbul", "", ...paragraphs.flatMap((p) => [p, ""])].join(
        "\r\n",
      );
      writeFileSync(docPath, md, "utf8");

      const rt = new Runtime({ configPath: join(dir, "absent.json") });
      const outline = await handleOutline({ path: docPath }, rt);
      expect(outline.error).toBeUndefined();
      expect(LONE_SURROGATE.test(JSON.stringify(outline))).toBe(false);
      const stamp = outline.doc_version!;

      const sec = await handleSection({ path: docPath, section_line: 3, doc_version: stamp }, rt);
      expect(sec.error).toBeUndefined();
      const secPayload = sec.payload as {
        content: string;
        truncated: boolean;
        paragraph_map?: { paragraphs: Array<{ start_line: number; clue: string }> };
      };
      expect(secPayload.truncated).toBe(true);
      expect(secPayload.paragraph_map?.paragraphs.length).toBeGreaterThan(0);
      expect(LONE_SURROGATE.test(JSON.stringify(sec))).toBe(false);

      // CRLF 下通过 paragraph_map 给出的 start_line 中途入场必须成功且无孤儿代理对
      const jumpLine = secPayload.paragraph_map!.paragraphs[secPayload.paragraph_map!.paragraphs.length - 1].start_line;
      const jumped = await handleSection(
        { path: docPath, section_line: 3, start_from_line: jumpLine, doc_version: stamp },
        rt,
      );
      expect(jumped.error).toBeUndefined();
      expect(LONE_SURROGATE.test(JSON.stringify(jumped))).toBe(false);

      const searched = await handleSearch({ path: docPath, query: "关键线索词20" }, rt);
      expect(searched.error).toBeUndefined();
      expect(LONE_SURROGATE.test(JSON.stringify(searched))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
