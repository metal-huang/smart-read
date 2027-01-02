/**
 * B1-2：截断/裁剪诊断的结构化事实源。MCP notices 与 CLI stderr 各自从生产方事实渲染，
 * 验证真实输出不再按英文子串猜，也不把字节闸误报成「调高 limit/--limit」。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { deliveryFactsOf, renderCliDiagnostics } from "../../src/deliveryDiagnostics.js";
import type { PathAnchor } from "../../src/roots.js";
import { handleSearch, handleSection } from "../../src/router.js";
import { runCli } from "../../src/cli/main.js";
import { buildLineStarts } from "../../src/pipeline/sectionIndexer.js";
import { sliceLines } from "../../src/util/text/sliceLines.js";

const TMP = fileURLToPath(new URL("../.tmp/delivery-diagnostics/", import.meta.url));
const PREAMBLE_DOC = join(TMP, "big-preamble.md");
const NORMAL_DOC = join(TMP, "normal.md");
const LIMIT_DOC = join(TMP, "limit.md");
const MANY_DOC = join(TMP, "many.md");
const BYTE_DOC = join(TMP, "byte.md");
const ABSENT_CONFIG = join(TMP, "absent-config.json");
let preambleSource = "";

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  const lines = Array.from({ length: 400 }, (_, i) => `文头第${i + 1}行${"填充文字".repeat(16)}`);
  preambleSource = `${lines.join("\n")}\n\n# 正文\n正文内容\n`;
  writeFileSync(PREAMBLE_DOC, preambleSource, "utf8");
  writeFileSync(NORMAL_DOC, "前言散行\n\n# 标题\n正文\n", "utf8");
  writeFileSync(
    LIMIT_DOC,
    ["# 命中样本", ...Array.from({ length: 5 }, (_, i) => `第${i + 2}行 needle 内容`)].join("\n"),
    "utf8",
  );
  writeFileSync(
    MANY_DOC,
    ["# 多条命中", ...Array.from({ length: CONFIG.searchMaxHits + 5 }, (_, i) => `第${i + 2}行 needle`)].join("\n"),
    "utf8",
  );
  writeFileSync(
    BYTE_DOC,
    [
      "# 宽行海",
      ...Array.from({ length: 130 }, (_, i) => {
        const n = i + 2;
        const hit = n === 60 || n === 120;
        return `${hit ? `第${n}行蓝鲸` : `第${n}行`}${"填".repeat(hit ? 198 : 200)}`;
      }),
    ].join("\n"),
    "utf8",
  );
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("B1-2 preamble 截断事实与续读", () => {
  it("截断时不声称整份文头已返回；续读各页可拼回完整原文", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    let offset: number | undefined;
    const pages: string[] = [];
    let firstNotice = "";
    let pagesCount = 0;
    const readPage = async (): Promise<void> => {
      const envelope = await handleSection(
        {
          path: PREAMBLE_DOC,
          section_line: 1,
          doc_version: "unverified",
          ...(offset === undefined ? {} : { content_offset: offset }),
        },
        rt,
      );
      const payload = envelope.payload as {
        content: string;
        truncated: boolean;
        next_content_offset: number | null;
        direct_bytes: number;
      };
      if (pagesCount === 0) {
        expect(payload.truncated).toBe(true);
        firstNotice = (envelope.notices ?? []).find((n) => n.includes("preamble")) ?? "";
        expect(firstNotice).toContain("Only the first part of the preamble was returned");
        expect(firstNotice).toContain(`bytes 0-`);
        expect(firstNotice).toContain(`of ${payload.direct_bytes}`);
        expect(firstNotice).toContain("Continue at content_offset=");
        expect(envelope.notices?.some((n) => n.includes("whole preamble"))).toBe(false);
      } else {
        expect(firstNotice).toContain("Only the first part");
      }
      pages.push(payload.content);
      pagesCount++;
      if (!payload.truncated) {
        expect(payload.next_content_offset).toBeNull();
        return;
      }
      expect(typeof payload.next_content_offset).toBe("number");
      offset = payload.next_content_offset!;
      if (pagesCount > 20) throw new Error("preamble continuation did not converge");
      await readPage();
    };
    await readPage();
    expect(pagesCount).toBeGreaterThan(1);
    const starts = buildLineStarts(preambleSource);
    const firstHeadingLine = preambleSource.split("\n").findIndex((l) => l.startsWith("# ")) + 1;
    const expected = sliceLines(preambleSource, starts, 1, firstHeadingLine - 1);
    expect(pages.join("")).toBe(expected);
  });

  it("完整文头保留原 notice；CLI 正常成功不输出诊断", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const envelope = await handleSection({ path: NORMAL_DOC, section_line: 1, doc_version: "unverified" }, rt);
    expect(envelope.notices?.some((n) => n.includes("The whole preamble (lines 1-2) was returned"))).toBe(true);
    const run = await runCli({ action: "section", path: NORMAL_DOC, sectionLine: 1 });
    expect(run.code).toBe(0);
    expect(run.stderr).toEqual([]);
    expect(run.stdout).toContain("前言散行");
  });

  it("中文文头续读的字节范围按 UTF-8 起点，到尾时不声称返回了后缀", async () => {
    const doc = join(TMP, "cjk-preamble.md");
    const prefix = "中".repeat(15000);
    writeFileSync(doc, `${prefix}\n\n# 正文\n`, "utf8");
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const first = await handleSection({ path: doc, section_line: 1, doc_version: "unverified" }, rt);
    const firstPayload = first.payload as { next_content_offset: number | null; content_bytes: number };
    expect(firstPayload.next_content_offset).toBe(6000);
    const second = await handleSection(
      { path: doc, section_line: 1, doc_version: "unverified", content_offset: firstPayload.next_content_offset! },
      rt,
    );
    const secondNotice = (second.notices ?? []).find((n) => n.includes("preamble")) ?? "";
    expect(secondNotice).toContain("Only part of the preamble was returned");
    expect(secondNotice).not.toContain("Only the first part");
    expect(secondNotice).toContain(`bytes ${firstPayload.content_bytes}-`);
    expect(secondNotice).not.toContain("bytes 6000-");
    const end = await handleSection(
      { path: doc, section_line: 1, doc_version: "unverified", content_offset: prefix.length + 2 },
      rt,
    );
    const endText = (end.notices ?? []).join("\n");
    expect(endText).toContain("no preamble text was returned");
    expect(endText).not.toContain("remaining suffix");
  });

  it("CLI 截断文头从事实渲染：提示 --content-offset 与范围，不谎称整份", async () => {
    const run = await runCli({ action: "section", path: PREAMBLE_DOC, sectionLine: 1 });
    expect(run.code).toBe(0);
    const stderr = run.stderr.join("\n");
    expect(stderr).toContain("preamble spans lines 1-");
    expect(stderr).toContain("--content-offset 0");
    expect(stderr).toContain("continue with --content-offset");
    expect(stderr).not.toContain("whole preamble");
    expect(run.stdout).toContain("文头第1行");
  });
});

describe("B1-2 search 截断/裁剪事实在 MCP 与 CLI 一致", () => {
  it("条数闸未满：MCP 建议提高 limit；CLI 给 --limit 当前值与上限", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const envelope = await handleSearch({ path: LIMIT_DOC, query: "needle", limit: 2 }, rt);
    expect(envelope.notices?.some((n) => n.includes("limit=2 returned only the first 2"))).toBe(true);
    expect(envelope.notices?.some((n) => n.includes("Raise limit (maximum 100)"))).toBe(true);
    const run = await runCli({ action: "search", path: LIMIT_DOC, query: "needle", limit: 2 });
    expect(run.code).toBe(0);
    const stderr = run.stderr.join("\n");
    expect(stderr).toContain("5 hits found, 2 printed with --limit 2");
    expect(stderr).toContain("raise --limit (maximum 100) to see more");
    expect(stderr).not.toContain("use --limit to see the rest");
    expect(run.stdout).toContain("needle");
  });

  it("条数闸已满：MCP 指出 limit 已到上限；CLI 不再建议加 limit", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const envelope = await handleSearch({ path: MANY_DOC, query: "needle", limit: CONFIG.searchMaxHits }, rt);
    expect(envelope.notices?.some((n) => n.includes("limit is already at its maximum (100)"))).toBe(true);
    expect(envelope.notices?.some((n) => n.includes("Raise limit"))).toBe(false);
    const run = await runCli({
      action: "search",
      path: MANY_DOC,
      query: "needle",
      limit: CONFIG.searchMaxHits,
    });
    expect(run.code).toBe(0);
    const stderr = run.stderr.join("\n");
    expect(stderr).toContain(`--limit is already at its maximum (${CONFIG.searchMaxHits})`);
    expect(stderr).toContain("narrow the query");
    expect(stderr).not.toContain("raise --limit");
    expect(stderr).not.toContain("use --limit");
  });

  it("字节闸先停：两边都不建议调高 limit，并给精读指引", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const envelope = await handleSearch({ path: BYTE_DOC, query: "蓝鲸", context: 50 }, rt);
    const payload = envelope.payload as { total_hits: number; shown_hits: number; truncated: boolean };
    expect(payload.total_hits).toBe(2);
    expect(payload.shown_hits).toBe(1);
    expect(payload.truncated).toBe(true);
    const byteNotice = (envelope.notices ?? []).find((n) => n.includes("fit only the first")) ?? "";
    expect(byteNotice).toContain("Found 2 hits");
    expect(byteNotice).toContain("fit only the first 1");
    expect(byteNotice).toContain("smart_read_section");
    expect(byteNotice).not.toContain("Raise limit");
    const contextNotice = (envelope.notices ?? []).find((n) => n.includes("Context lines requested")) ?? "";
    expect(contextNotice).toContain("were trimmed by the 40 KB whole-response budget");
    const run = await runCli({ action: "search", path: BYTE_DOC, query: "蓝鲸", context: 50 });
    expect(run.code).toBe(0);
    const stderr = run.stderr.join("\n");
    expect(stderr).toContain("2 hits found, 1 printed; the 40 KB whole-response budget fit only the first 1");
    expect(stderr).toContain("read the owning sections with --line");
    expect(stderr).not.toContain("raise --limit");
    expect(stderr).not.toContain("use --limit");
    expect(stderr).toContain("--context 50 was trimmed by the 40 KB whole-response budget");
    expect(stderr).not.toContain("smart_read_section");
  });

  it("统计降级（固定开销耗尽）的交付事实与 CLI 渲染互斥：不含普通裁剪或保留命中行措辞", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const singleLong = join(TMP, "single-long-fallback.md");
    const pad = (tag: string) => Array.from({ length: 4 }, (_, i) => `${tag}${i} ${"x".repeat(160)}`).join("\n");
    writeFileSync(
      singleLong,
      `# Single ${"section_anchor ".repeat(30)}\n\n${pad("before")}\nmatch_target ${"detail ".repeat(24)}\n${pad("after")}\n`,
      "utf8",
    );
    const base = await handleSearch({ path: singleLong, query: "match_target", context: 0 }, rt);
    const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
    // 锚定公告刚好把「单条命中」挤出 40KB，同时保留足够余量容纳统计降级文案与 hint，与检出目录路径长短无关
    const padLen = Math.max(1, CONFIG.searchResponseMaxBytes - baseBytes + 60);
    const anchor: PathAnchor = {
      resolvePath: (raw: string) => Promise.resolve({ ok: true, absPath: raw, notice: "n".repeat(padLen) }),
    };
    const envelope = await handleSearch({ path: singleLong, query: "match_target", context: 4 }, rt, anchor);
    const facts = deliveryFactsOf(envelope);
    expect(facts).toEqual([{ code: "search.fixedOverhead", totalHits: 1 }]);
    const cliLines = renderCliDiagnostics(facts).join("\n");
    expect(cliLines).toContain("fixed response overhead exhausted the budget");
    expect(cliLines).not.toContain("hit lines and anchors are preserved");
    expect(cliLines).not.toContain("raise --limit");
  });

  it("正常完整搜索：MCP 不带截断 notice，CLI stderr 为空且退出码 0", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    const envelope = await handleSearch({ path: LIMIT_DOC, query: "needle", limit: 10 }, rt);
    expect((envelope.notices ?? []).some((n) => n.includes("Found 5 hits"))).toBe(false);
    const run = await runCli({ action: "search", path: LIMIT_DOC, query: "needle", limit: 10 });
    expect(run.code).toBe(0);
    expect(run.stderr).toEqual([]);
    expect(run.stdout).toContain("needle");
  });
});
