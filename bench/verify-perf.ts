#!/usr/bin/env tsx
/**
 * 性能守卫（DESIGN M2.5 §8 H3）。与度量台分工：`bench:perf` 只看不判，本脚本只判不看。
 *
 * 三条纪律（§8 H3 + 门禁方案 G20/G25 同源）：
 * 1. **确定性指标锁死**：token 数、条目数、窗数、占比这类逐次全等的值按精确值/紧区间断言；
 * 2. **耗时只给 ×1.3 缓冲，且取 3 次中位数**——同一指标跨日实测波动可达 2.5 倍（54–135ms），
 *    单次测量的 1.3 倍会把机器噪声判成回归；
 * 3. **每语料独立子进程**：共用进程被前序用例的 JIT 预热污染，数字不可信（度量台头注同此）。
 *
 * 语料缺失 ⇒ 明确报错退出，绝不静默跳过（跳过会让守卫长期假绿）。
 * 本脚本属于"全量检查"档，不进 pre-commit 钩子。
 *
 * 用法：npm run check:perf
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../src/config.js";

const CORPUS = fileURLToPath(new URL("./corpus/", import.meta.url));
const MEASURE = fileURLToPath(new URL("./measure-perf.ts", import.meta.url));
const KEYS = ["structured", "giant", "prose", "wide"] as const;
type Key = (typeof KEYS)[number];
type MetricId = string;

/** 耗时类指标的基线（ms/秒），按 2026-09-22 三次中位数标定；缓冲见 TIME_BUFFER */
const TIME_BASELINE: Record<MetricId, number> = {
  "structured.outline_cold_ms": 3_000,
  "structured.outline_hot_ms": 2,
  "giant.hop1_ms": 80,
  "giant.hop2_ms": 75,
  "prose.degraded_outline_cold_ms": 600,
};
const TIME_BUFFER = 1.3;
const RUNS = 3;

interface Check {
  id: string;
  max?: number;
  min?: number;
  exact?: number;
  why: string;
}

/** 确定性守卫：宁可今天红，也不让回归悄悄溜过去 */
const CHECKS: Check[] = [
  // 结构化长文（1040 节 / 54 万 token）
  { id: "structured.doc_tokens", exact: 542_482, why: "全文 token 变了说明语料或词表变了，其余比例类阈值同时失效" },
  { id: "structured.total_sections", exact: 1_040, why: "大纲节数由语料决定" },
  { id: "structured.first_window_body_tokens", max: 1_800, why: `首窗必须是地图不是领土（预算 ${CONFIG.overviewTokenBudget} 启发式单位，载体精确编码）` },
  { id: "structured.first_window_ratio_pct", max: 1.0, why: "AC-1 要求 <10%，现水位 0.3%，留 3 倍余量仍远低于红线" },
  { id: "structured.full_outline_ratio_pct", max: 5, why: "完整大纲占全文比：C1 前 32.9% → C1 后 25.0% → 骨架折叠后 1.8%（条数守卫已锁死，这条是成本面兜底）" },
  { id: "structured.full_outline_windows", exact: 8, why: "翻页窗数是 B/C 组预算机制的行为指纹；2026-09-22「大目录先给骨架」裁定后由 86 → 8" },
  { id: "structured.full_outline_entries", exact: 240, why: "呈现序列条数＝前两层骨架。折叠失效会立刻涨回 1040" },
  { id: "structured.first_window_entries", min: 20, why: `骨架视角下首窗应装几十条（预算 ${CONFIG.overviewTokenBudget} 启发式单位），防预算被误调成碎片` },
  // 巨型节：单节规模与不再编码剩余全文的账本
  { id: "giant.giant_section_tokens", exact: 746_635, why: "该节 token 数（子树求和口径）" },
  // 降级散文：分段粒度 + 列表成本
  { id: "prose.paragraph_count", exact: 600, why: "语料段数" },
  { id: "prose.chunk_count", max: 80, why: "C2 前为 600（一段一 chunk）；80 是能容忍的最低压缩比边界" },
  { id: "prose.first_window_ratio_pct", max: 5, why: "降级首窗占比：现 2%" },
  { id: "prose.full_list_ratio_pct", max: 20, why: "完整降级列表：C2 前 115%，现 11%" },
  { id: "prose.full_list_windows", max: 8, why: "列表窗数（C2 前 55）" },
  // 扁平超宽：E 组收敛的面包屑
  { id: "wide.single_section_body_tokens", max: 150, why: "E 前 2461（299 条兄弟全枚举），E 后 91" },
  { id: "wide.breadcrumb_fields", max: 4, why: "面包屑字段数恒定，不随同级数增长" },
  { id: "wide.outline_entries", exact: 301, why: "同级节数" },
  { id: "wide.outline_windows", exact: 9, why: "301 条 ÷ 首窗预算" },
  // 内存面：RSS 波动大，只给宽带上限（软档另说，这里按资源类紧一档）
  { id: "structured.rss_mb", max: 320, why: "反模式 7 的内存面；A 组前实测 220–366MB" },
  { id: "giant.rss_mb", max: 320, why: "同上" },
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function collect(): Record<string, number[]> {
  const acc: Record<string, number[]> = {};
  for (let run = 0; run < RUNS; run++) {
    const out = execFileSync(process.execPath, ["--import", "tsx", MEASURE, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(out) as Record<Key, Record<string, number>>;
    for (const key of KEYS) {
      for (const [metric, value] of Object.entries(parsed[key] ?? {})) {
        const id = `${key}.${metric}`;
        (acc[id] ??= []).push(value);
      }
    }
    process.stdout.write(`  第 ${run + 1}/${RUNS} 轮完成\n`);
  }
  return acc;
}

function main(): void {
  const manifestPath = `${CORPUS}manifest.json`;
  if (!existsSync(manifestPath)) {
    console.error(`语料缺失：${manifestPath}\n先跑：npm run bench:gen（守卫拒绝在无语料时静默通过）`);
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { scale: number };
  if (manifest.scale !== 1) {
    console.error(`阈值按 scale=1 标定，当前语料 scale=${manifest.scale}。跑 npm run bench:gen 复原，或改本文件的基线表。`);
    process.exit(1);
  }

  console.log(`性能守卫｜${RUNS} 轮取中位数｜每语料独立子进程｜基线 2026-09-22`);
  const samples = collect();
  const failures: string[] = [];
  const timeReport: string[] = [];
  for (const [id, values] of Object.entries(samples)) {
    const med = median(values);
    const base = TIME_BASELINE[id];
    if (base !== undefined) {
      const limit = base * TIME_BUFFER;
      timeReport.push(`  ${id.padEnd(40)} 中位 ${med.toFixed(0)}｜上限 ${limit.toFixed(0)}（基线 ×${TIME_BUFFER}）${med > limit ? "  ✗" : ""}`);
      if (med > limit) failures.push(`${id}：中位 ${med.toFixed(0)} 超耗时上限 ${limit.toFixed(0)}`);
    }
  }
  for (const check of CHECKS) {
    const values = samples[check.id];
    if (!values || values.length === 0) {
      failures.push(`${check.id}：度量台未输出该指标（脚本或指标名被改）`);
      continue;
    }
    const med = median(values);
    const spread = Math.max(...values) - Math.min(...values);
    if (check.exact !== undefined && med !== check.exact) {
      failures.push(`${check.id}：期望恰为 ${check.exact}，实测 ${med}${spread ? `（${RUNS} 轮极差 ${spread}——确定性指标不该有极差）` : ""}｜${check.why}`);
      continue;
    }
    if (spread !== 0 && check.exact !== undefined) {
      failures.push(`${check.id}：确定性指标在 ${RUNS} 轮间抖动（极差 ${spread}）｜${check.why}`);
      continue;
    }
    if (check.max !== undefined && med > check.max) failures.push(`${check.id}：${med} > 上限 ${check.max}｜${check.why}`);
    if (check.min !== undefined && med < check.min) failures.push(`${check.id}：${med} < 下限 ${check.min}｜${check.why}`);
  }

  if (timeReport.length) console.log(`\n耗时（软档，${TIME_BUFFER}× 缓冲）：\n${timeReport.join("\n")}`);
  if (failures.length > 0) {
    console.error(`\n✗ 性能守卫失败 ${failures.length} 项：`);
    for (const f of failures) console.error(`  - ${f}`);
    console.error("\n回归需当场解释：是设计变了（改本文件基线并在 IMPL 记日期）还是实现退化了（修实现）。");
    process.exit(1);
  }
  console.log(`\n✓ 性能守卫通过（${CHECKS.length} 项确定性断言 + ${Object.keys(TIME_BASELINE).length} 项耗时带宽）`);
}

main();
