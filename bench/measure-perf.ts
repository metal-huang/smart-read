#!/usr/bin/env tsx
/**
 * 性能基线度量（DESIGN M2.5 §1 证据的复现入口，§8 H5）。
 *
 * 只度量、不断言——阈值断言属性能守卫测试（§8 H3，待建）。
 * 语料缺失时先跑：npm run bench:gen
 *
 * 入口经裁定 9 迁到四个语义化 handler（原单入口 handleSmartRead 已删除）。走 handler 层而非
 * MCP 协议层：度量的是产品自身的解析/编码/装配成本，与消息传输无关。section 读取带 path
 * （2026-09-28 裁定 28 起必填，恒为 path 锚定）。
 *
 * 每个语料在**独立子进程**中度量：分词编码是纯 CPU 热循环，V8 的 JIT 分层会被前序
 * 编码预热，同一份文档的耗时可差 2 倍以上。共用进程会让基线随执行顺序漂移，故禁止。
 * 子进程内不做任何预热，首个调用即生产环境"服务启动后第一次工具调用"的真实路径。
 *
 * 用法：
 *   npm run bench:perf                      全部语料
 *   npx tsx bench/measure-perf.ts --only=giant   单个（giant|structured|prose|wide）
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "../src/tokenEstimator.js";
import { handleOutline, handleSearch, handleSection } from "../src/router.js";
import { Runtime } from "../src/runtime.js";
import { CONFIG } from "../src/config.js";
import type { Envelope, OutlineEntry } from "../src/types.js";
// 度量台与测试共用同一个"消费方视角"读取器：大纲读 Markdown 目录行，行式那套由 rowTable 的单测自证
import { outlineEntries, outlineWire } from "../tools/csv.js";

const CORPUS = fileURLToPath(new URL("./corpus/", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const KEYS = ["structured", "giant", "prose", "wide"] as const;
type Key = (typeof KEYS)[number];

const fileOf = (key: Key): string =>
  ({
    structured: "structured-chapters.md",
    giant: "giant-section.md",
    prose: "flat-prose.md",
    wide: "wide-siblings.md",
  })[key];

const TITLE = { structured: "三层结构化长文", giant: "单巨型节", prose: "无标题散文", wide: "扁平超宽" } as const;

/** read_section 单跳预算，与生产配置同源 */
const HOP_BUDGET_TOKENS = CONFIG.sectionTokenBudget;

interface OutlinePayload {
  file_meta: { total_tokens_estimate: number };
  structure: {
    total_sections: number;
    truncated: boolean;
    /** 裁定 22⑤：续读游标就是源文件行号（1 基），不再是序列序位 */
    next_outline_from_line: number | null;
    presentation: { form: string; folded_below_level: number | null; encoding: string };
    /** 裁定 20：大纲载体是 Markdown 目录行文本 */
    outline: string;
  };
}

interface SectionPayload {
  content: string;
  truncated: boolean;
  next_content_offset: number | null;
  remaining_tokens: number;
  breadcrumb: { parent?: string; prev?: string; next?: string; siblings_total: number };
}

const structureOf = (e: Envelope) => (e.payload as OutlinePayload).structure;

const rows: string[][] = [];
/** 机器可读出口（H3 守卫用）：稳定 id → 数值。人类读的表与守卫读的数是同一次测量的两个投影 */
const numerics: Record<string, number> = {};
function metric(name: string, value: string, note = ""): void {
  rows.push([name, value, note]);
}
function num(id: string, value: number): number {
  numerics[id] = value;
  return value;
}

/**
 * 响应体精确 token：信封字段 `token_estimate` 自 A 组起走启发式估算（设计 §3.2-3），
 * 度量台要看"这份大纲到底多大"必须自己精确编码一遍——基准是离线指标，允许付全量编码成本。
 * 大纲自裁定 20 起是 Markdown 目录行文本，体积类指标一律直接量这块文本（连同信封一起编码会虚高）。
 */
const bodyTokens = (payload: unknown): number => estimateTokens(JSON.stringify(payload));
const wireTokens = (wire: string): number => estimateTokens(wire);

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = Date.now();
  const r = await fn();
  return [r, Date.now() - t];
}

/** 翻完整个大纲呈现序列（B 组翻页契约），返回条目、窗数与**实际线上载体**的 token 合计 */
async function pageOutline(rt: Runtime, path: string) {
  const entries: OutlineEntry[] = [];
  let fromLine: number | undefined = undefined;
  let docVersion: string | undefined;
  let windows = 0;
  let form = "";
  let wire = 0;
  for (;;) {
    const envelope = await handleOutline(
      {
        path,
        ...(fromLine === undefined ? {} : { outline_from_line: fromLine, doc_version: docVersion }),
      },
      rt,
    );
    docVersion = envelope.doc_version;
    const structure = structureOf(envelope);
    entries.push(...outlineEntries(structure));
    wire += wireTokens(outlineWire(structure));
    form = structure.presentation.form;
    windows++;
    if (!structure.truncated) break;
    fromLine = structure.next_outline_from_line!;
    if (windows > 500) throw new Error("大纲翻页未收敛");
  }
  return { entries, windows, form, wire };
}

async function measureOne(key: Key): Promise<void> {
  const path = `${CORPUS}${fileOf(key)}`;
  if (!existsSync(path)) {
    console.error(`语料缺失：${path}\n先跑：npm run bench:gen`);
    process.exit(1);
  }
  // 度量必须确定性：显式给不存在的配置路径，开发者本人的 ~/.smartread/config.json
  // （白名单/首行开关/遥测）一律影响不了测量（缺陷 2 同款隔离，2026-10-06）
  const rt = new Runtime({ configPath: `${CORPUS}absent-config.json` });

  if (key === "structured") {
    const [cold, coldMs] = await timed(() => handleOutline({ path }, rt));
    const cs = structureOf(cold);
    const [hot, hotMs] = await timed(() => handleOutline({ path }, rt));
    const hs = structureOf(hot);
    const docTokens = (hot.payload as OutlinePayload).file_meta.total_tokens_estimate;
    num("doc_tokens", docTokens);
    num("total_sections", cs.total_sections);
    metric(
      "outline 冷（服务启动后首次调用）",
      `${coldMs} ms`,
      `全文 ${docTokens} token / ${cs.total_sections} 节，含编码器构建与 JIT 冷启动`,
    );
    metric("outline 热（解析已缓存）", `${hotMs} ms`, "全文 token、呈现序列与响应体编码均不在请求路径上");
    const firstBody = wireTokens(outlineWire(hs));
    num("outline_cold_ms", coldMs);
    num("outline_hot_ms", hotMs);
    num("first_window_body_tokens", firstBody);
    // 裁定 22 的主闸量的就是这个：整次响应的 UTF-8 字节（含信封、评分、指南、名片原文）
    num("first_window_response_bytes", Buffer.byteLength(JSON.stringify(hot), "utf8"));
    num("first_window_ratio_pct", +((firstBody / docTokens) * 100).toFixed(2));
    metric(
      "响应体 / 全文 token（首窗）",
      `${((firstBody / docTokens) * 100).toFixed(1)}%`,
      `${firstBody} vs ${docTokens}｜大纲载体精确编码｜AC-1 要求 <10%`,
    );
    const full = await pageOutline(rt, path);
    num("full_outline_tokens", full.wire);
    num("full_outline_ratio_pct", +((full.wire / docTokens) * 100).toFixed(2));
    num("full_outline_windows", full.windows);
    num("full_outline_entries", full.entries.length);
    num("first_window_entries", outlineEntries(hs).length);
    metric(
      "└ 完整大纲 / 全文 token",
      `${((full.wire / docTokens) * 100).toFixed(1)}%`,
      `${full.wire} token 分 ${full.windows} 窗交付（presentation=${full.form}）`,
    );
    metric(
      "└ 首窗条目数",
      String(outlineEntries(hs).length),
      `双闸 ${CONFIG.outlineWindowMaxBytes} 字节(整次响应) / ${CONFIG.outlineWindowMaxLines} 行，序列共 ${full.entries.length} 条`,
    );
    // search 整次响应字节（批 B 裁定 2 的 40 KB 闸在度量台的探头，2026-10-06 台账条 4）：
    // 信封不含任何计时字段、检索与排序全确定 ⇒ 字节数逐次全等，走确定性守卫表。
    // query="批次 100" 命中超百条、真撞字节闸（2026-10-06 实测 40717 B，距闸 243 B）——
    // 这个探头同时证明"闸在工作"：实现放超或闸值脱钩都会红。
    const [searchEnv] = await timed(() => handleSearch({ query: "批次 100", path }, rt));
    const searchBytes = Buffer.byteLength(JSON.stringify(searchEnv), "utf8");
    num("search_response_bytes", searchBytes);
    metric(
      "search 整次响应字节",
      `${searchBytes} B`,
      `query="批次 100"｜硬顶 ${CONFIG.searchResponseMaxBytes} B（批 B 裁定 2，与大纲主闸同尺）`,
    );
  }

  if (key === "giant") {
    const [ov] = await timed(() => handleOutline({ path }, rt));
    const giantNode = (await pageOutline(rt, path)).entries.find((n) => n.title.includes("巨型节"))!;
    const giantLine = giantNode.line_range[0];
    const [h1, h1Ms] = await timed(() =>
      handleSection({ section_line: giantLine, doc_version: ov.doc_version!, path }, rt),
    );
    const p1 = h1.payload as SectionPayload;
    const [h2, h2Ms] = await timed(() =>
      handleSection(
        {
          section_line: giantLine,
          doc_version: h1.doc_version!,
          content_offset: p1.next_content_offset!,
          path,
        },
        rt,
      ),
    );
    const hops = Math.ceil(p1.remaining_tokens / HOP_BUDGET_TOKENS) + 1;
    num("giant_section_tokens", giantNode.token_estimate);
    num("hop1_ms", h1Ms);
    num("hop2_ms", h2Ms);
    num("projected_full_read_seconds", +((h1Ms + h2Ms * (hops - 1)) / 1000).toFixed(1));
    metric(
      "该节规模",
      `${giantNode.token_estimate} token`,
      `${readFileSync(path, "utf8").length} 字符的文档，正文集中在单个二级节`,
    );
    metric(
      "首跳（冷，含编码冷启动）",
      `${h1Ms} ms`,
      `交付 ${p1.content.length} 字符｜剩余 ${p1.remaining_tokens} token（密度估算值，A 组后不再编码剩余全文）`,
    );
    metric("续读第二跳（热）", `${h2Ms} ms`, `交付 ${(h2.payload as SectionPayload).content.length} 字符`);
    metric(
      "读完该节推算总耗时",
      `${((h1Ms + h2Ms * (hops - 1)) / 1000).toFixed(0)} 秒`,
      `约 ${hops} 跳 × ${HOP_BUDGET_TOKENS} token/跳（跳数按剩余估算推算，非精确）`,
    );
  }

  if (key === "prose") {
    const [ov, ovMs] = await timed(() => handleOutline({ path }, rt));
    const os = structureOf(ov);
    const source = readFileSync(path, "utf8");
    const docTokens = estimateTokens(source);
    const paraCount = source.split("\n\n").length;
    num("degraded_outline_cold_ms", ovMs);
    num("doc_tokens", docTokens);
    num("paragraph_count", paraCount);
    num("chunk_count", os.total_sections);
    metric("outline 冷", `${ovMs} ms`, `${ov.structure_level}｜${docTokens} token 全文`);
    metric(
      "降级 chunk 数",
      String(os.total_sections),
      `${paraCount} 个自然段 ÷ 约 ${Math.round(paraCount / os.total_sections)} 段/组（预算 degradedChunkTokenBudget=${CONFIG.degradedChunkTokenBudget}；C2 前为一段一 chunk=${paraCount}）`,
    );
    const proseBody = wireTokens(outlineWire(os));
    num("first_window_body_tokens", proseBody);
    num("first_window_ratio_pct", +((proseBody / docTokens) * 100).toFixed(2));
    metric(
      "响应体 / 全文 token（首窗）",
      `${((proseBody / docTokens) * 100).toFixed(0)}%`,
      `${proseBody} vs ${docTokens}｜大纲载体精确编码｜AC-1 要求 <10%`,
    );
    const full = await pageOutline(rt, path);
    num("full_list_ratio_pct", +((full.wire / docTokens) * 100).toFixed(2));
    num("full_list_windows", full.windows);
    metric(
      "└ 完整列表 / 全文 token",
      `${((full.wire / docTokens) * 100).toFixed(0)}%`,
      `${full.entries.length} 条分 ${full.windows} 窗（presentation=${full.form}）`,
    );
  }

  if (key === "wide") {
    const [ov] = await timed(() => handleOutline({ path }, rt));
    // wire 的 title 带层级前缀（D1 落地后为原文行），归一化后再比对
    const target = (await pageOutline(rt, path)).entries.find((n) => n.title.replace(/^#+\s*/, "") === "节5");
    if (!target) throw new Error(`未找到目标节「节5」，slug 规则可能已变更`);
    const [rs] = await timed(() =>
      handleSection({ section_line: target.line_range[0], doc_version: ov.doc_version!, path }, rt),
    );
    const rp = rs.payload as SectionPayload;
    const wideBody = bodyTokens(rs.payload);
    num("single_section_body_tokens", wideBody);
    num("breadcrumb_fields", Object.keys(rp.breadcrumb).length);
    metric(
      "读单节响应体",
      `${wideBody} token`,
      `离线精确编码｜正文仅 ${rp.content.length} 字符｜同级 ${rp.breadcrumb.siblings_total} 节而 breadcrumb 只 ${Object.keys(rp.breadcrumb).length} 字段（E 组后恒定）`,
    );
    const full = await pageOutline(rt, path);
    num("outline_windows", full.windows);
    num("outline_entries", full.entries.length);
    metric(
      "└ 完整大纲窗数",
      String(full.windows),
      `${full.entries.length} 条同级节 ÷ 双闸 ${CONFIG.outlineWindowMaxBytes} 字节 / ${CONFIG.outlineWindowMaxLines} 行`,
    );
  }

  num("rss_mb", Math.round(process.memoryUsage().rss / 1048576));
  metric("进程 RSS 峰值", `${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`, fileOf(key));
}

function printRows(key: Key): void {
  console.log(`\n=== ${TITLE[key]}（${fileOf(key)}）===`);
  for (const [name, value, note] of rows) console.log(`  ${name.padEnd(30)} ${value.padStart(12)}   ${note}`);
}

/** --json：只出机器可读数值（H3 守卫的输入），人类表照旧走默认输出 */
function emitJson(key: Key): void {
  console.log(JSON.stringify({ key, metrics: numerics }));
}

function runAll(json: boolean): void {
  if (!json) {
    const manifest = JSON.parse(readFileSync(`${CORPUS}manifest.json`, "utf8")) as { scale: number };
    console.log(`语料 scale=${manifest.scale}｜每语料独立进程（顺序无关）｜${new Date().toISOString().slice(0, 10)}`);
  }
  const collected: Record<string, Record<string, number>> = {};
  for (const key of KEYS) {
    if (json) {
      const out = execFileSync(process.execPath, ["--import", "tsx", SELF, `--only=${key}`, "--json"], {
        encoding: "utf8",
      });
      for (const line of out.trim().split("\n")) {
        const parsed = JSON.parse(line) as { key: Key; metrics: Record<string, number> };
        collected[parsed.key] = parsed.metrics;
      }
      continue;
    }
    execFileSync(process.execPath, ["--import", "tsx", SELF, `--only=${key}`], { stdio: "inherit" });
  }
  if (json) {
    console.log(JSON.stringify(collected));
    return;
  }
  console.log("\n本脚本只度量不断言；阈值守卫见 `npm run check:perf`（DESIGN M2.5 §8 H3）。");
  console.log("对照基线快照：DESIGN M2.5 §1（2026-09-21）。");
}

function main(): void {
  const only = process.argv.find((a) => a.startsWith("--only="))?.split("=")[1];
  const json = process.argv.includes("--json");
  if (only) {
    if (!KEYS.includes(only as Key)) {
      console.error(`未知语料键：${only}（可用：${KEYS.join(" | ")}）`);
      process.exit(1);
    }
    void measureOne(only as Key).then(() => (json ? emitJson(only as Key) : printRows(only as Key)));
    return;
  }
  runAll(json);
}

main();
