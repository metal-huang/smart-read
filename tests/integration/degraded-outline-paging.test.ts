/**
 * 降级（无标题段落）档 outline 的 40KB 分页与续读覆盖（P2-1）。
 *
 * 背景：2026-11-17 内容预算改双闸后 `degradedChunkByteBudget` 由 3000 变 9000 字节 / 3000 码元，
 * 每组能装约 3 倍内容，于是**默认 2MiB 文件上限内**的纯散文目录已装得进首窗、不再分页（见
 * reading-guide-cost.test.ts 的「不再分页」用例）。但「降级档 outline 撞 40KB → 分页续读」这条
 * 分支仍必须被覆盖。该分支只在文件足够大时才可达：需要约 1000 个封组（每组约 9000 字节），
 * 即约 8.6MB 的纯散文——超过默认 `maxFileSizeBytes` 2MiB。故本用例显式用一个放宽大小上限的配置
 * （64 MiB）构造合法的大文件语料，走的是产品真实支持的配置路径，不改任何默认值。
 *
 * 语料用字符串构造写入 tests/.tmp（gitignore 内），不新增受哈希门禁的 fixture。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../../src/runtime.js";
import { handleOutline } from "../../src/router.js";
import { outlineEntries } from "../../tools/csv.js";
import { CONFIG } from "../../src/config.js";
import type { Envelope, OutlineEntry } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/degraded-outline-paging/", import.meta.url));
const DOC = join(TMP, "big-prose.md");
const CFG = join(TMP, "big-limit.json");
/** 2000 个 1500 字段落：每组 2 段 ≈ 9000 字节 / 3000 码元（恰满双闸）⇒ 约 1000 组，目录必越 40KB */
const PARAGRAPH_COUNT = 2000;
const PARAGRAPH_CHARS = 1500;

interface StructureWire {
  truncated: boolean;
  next_outline_from_line: number | null;
  total_sections: number;
  outline: string;
  presentation: { form: string; encoding: string; folded_below_level: number | null };
}

let rt: Runtime;
let sourceLines = 0;

function structureOf(env: Envelope): StructureWire {
  return (env.payload as { structure: StructureWire }).structure;
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 显式放宽单文件上限：合法大文件，不触碰默认 2MiB
  writeFileSync(CFG, JSON.stringify({ maxFileSizeBytes: 64 * 1024 * 1024 }), "utf8");
  const body = Array.from({ length: PARAGRAPH_COUNT }, () => "填".repeat(PARAGRAPH_CHARS)).join("\n\n");
  writeFileSync(DOC, body, "utf8");
  sourceLines = readFileSync(DOC, "utf8").split("\n").length;
  rt = new Runtime({ configPath: CFG });
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("降级档 outline 40KB 分页与续读（P2-1）", () => {
  it("大散文目录撞 40KB：首窗 truncated=true、给续读游标，逐窗拼接覆盖全部段落组不重不漏", async () => {
    const first = await handleOutline({ path: DOC }, rt);
    expect(first.error).toBeUndefined();
    expect(first.structure_level).toBe("paragraphs");
    const s0 = structureOf(first);
    const totalSections = s0.total_sections;
    expect(s0.truncated).toBe(true);
    expect(s0.next_outline_from_line).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(totalSections).toBeGreaterThanOrEqual(900); // 确有上千段落组

    // 沿 next_outline_from_line 逐窗翻完，收集全部目录条目
    const entries: OutlineEntry[] = outlineEntries(s0);
    let fromLine: number | undefined = s0.next_outline_from_line!;
    let docVersion = first.doc_version!;
    let windows = 1;
    while (fromLine !== undefined) {
      // eslint-disable-next-line no-await-in-loop -- 下一窗游标来自上一窗，必须串行回放
      const env = await handleOutline({ path: DOC, outline_from_line: fromLine, doc_version: docVersion }, rt);
      expect(env.error).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(env), "utf8")).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
      const s = structureOf(env);
      docVersion = env.doc_version!;
      entries.push(...outlineEntries(s));
      fromLine = s.truncated ? s.next_outline_from_line! : undefined;
      if (++windows > 50) throw new Error("降级档 outline 翻页未收敛");
    }
    expect(windows).toBeGreaterThan(1); // 确实发生了分页
    expect(entries.length).toBe(totalSections);

    // 不重不漏：按文档序、首尾闭合、相邻组不重叠，整份目录覆盖 1..最后一行的全部段落组
    expect(entries[0].line_range[0]).toBe(1);
    expect(entries[entries.length - 1].line_range[1]).toBe(sourceLines);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i - 1].line_range[1]).toBeLessThan(entries[i].line_range[0]);
    }
    // 每组起始行严格递增（无重复条目）
    const starts = entries.map((e) => e.line_range[0]);
    expect(new Set(starts).size).toBe(starts.length);
  }, 30_000); // 大文件（≈8.6MB）解析 + 逐窗回放在共享高负载机上会超过默认 5s；本用例属重型集成，显式放宽
});
