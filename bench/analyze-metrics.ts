/**
 * analyze:metrics — 回读 ~/.smartread/metrics/*.jsonl，输出周级轨迹报告。
 *
 * 指标：平均每响应 token、响应/全文比、缓存命中率、调用序列分布。
 * 用法：npm run analyze:metrics [天数=7]
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface MetricRow {
  ts: number;
  tool: string;
  /** 2026-10-02 裁定 31 起不再记（无状态化）；旧日志里的行仍可能带它 */
  session_id?: string;
  doc_version?: string;
  mode: string;
  response_tokens: number;
  truncated: boolean;
  cache_hit: boolean;
  path?: string;
  size_bytes?: number;
  /** 2026-10-06 起叫 continue_cursor（section=字符偏移 / outline=行号）；旧日志里的行仍可能带 continue_offset */
  continue_cursor?: number;
  continue_offset?: number;
  parse_ms?: number;
  presentation?: string;
  score?: number;
}

const days = Number(process.argv[2] ?? 7);
const dir = join(homedir(), ".smartread", "metrics");

if (!existsSync(dir)) {
  console.log("遥测目录不存在（未开启过遥测？）：" + dir);
  process.exit(0);
}

const cutoff = Date.now() - days * 86_400_000;
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".jsonl"))
  .sort();

const rows: MetricRow[] = [];
for (const f of files) {
  for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as MetricRow;
      if (row.ts >= cutoff) rows.push(row);
    } catch {
      /* 坏行跳过 */
    }
  }
}

if (rows.length === 0) {
  console.log(`近 ${days} 天无遥测记录。`);
  process.exit(0);
}

// 按会话分组（裁定 31 后新日志没有 session_id，退化为按文档版本戳分组），保持时间序
const bySession = new Map<string, MetricRow[]>();
for (const r of rows) {
  const key = r.session_id ?? r.doc_version ?? "<anonymous>";
  const list = bySession.get(key) ?? [];
  list.push(r);
  bySession.set(key, list);
}

const totalResponses = rows.length;
const totalTokens = rows.reduce((s, r) => s + r.response_tokens, 0);
const avgTokens = Math.round(totalTokens / totalResponses);
const cacheHits = rows.filter((r) => r.cache_hit).length;
const truncatedCount = rows.filter((r) => r.truncated).length;

// 响应/全文比：只对 outline 响应算（它有 size_bytes 和 total_tokens_estimate）
const outlineRows = rows.filter((r) => r.tool === "smart_read_outline" && r.size_bytes && r.size_bytes > 0);
const avgRatio =
  outlineRows.length > 0
    ? (outlineRows.reduce((s, r) => s + r.response_tokens / ((r.size_bytes ?? 1) / 4), 0) / outlineRows.length).toFixed(
        3,
      )
    : "N/A";

// 工具调用分布
const toolCounts = new Map<string, number>();
for (const r of rows) toolCounts.set(r.tool, (toolCounts.get(r.tool) ?? 0) + 1);

// 调用序列分布（每组会话/文档版本的工具序列，取前 20 组）
const sequences: string[] = [];
for (const [, list] of [...bySession.entries()].slice(0, 20)) {
  sequences.push(list.map((r) => r.tool.replace("smart_read_", "")).join(" → "));
}

console.log(`=== 遥测报告（近 ${days} 天，${totalResponses} 次响应）===`);
console.log(`平均每响应 token：${avgTokens}`);
console.log(`响应/全文比（outline）：${avgRatio}`);
console.log(`缓存命中率：${((cacheHits / totalResponses) * 100).toFixed(1)}%（${cacheHits}/${totalResponses}）`);
console.log(`截断率：${((truncatedCount / totalResponses) * 100).toFixed(1)}%（${truncatedCount}/${totalResponses}）`);
console.log(`\n工具调用分布：`);
for (const [tool, count] of [...toolCounts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${tool}: ${count}（${((count / totalResponses) * 100).toFixed(1)}%）`);
}
console.log(`\n调用序列（前 ${sequences.length} 组，按会话/文档版本分组）：`);
for (const s of sequences) console.log(`  ${s}`);
