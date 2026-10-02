/**
 * 稳态（热身后）基准腿（裁定 18 的第二条腿；判定见 bench/verify-perf.ts）。
 *
 * 为什么不用 `vitest bench`：它的 bench 模式在 3.2.7 上拿不到机器可读结果
 * （`--reporter=json` 配 `--outputFile` / `--outputFile.json` 都不落文件），
 * 而它底层就是 tinybench——直接用原生 API，统计量一个不少（hz/mean/p75/p99/rme/samples），
 * 人类表格由 `Bench.table()` 出，守卫要的数据走 `--json` 标准输出。
 * 只有一处代价：tinybench 目前是 vitest 的传递依赖，本文件直接 import 它（见 IMPL H3 §5）。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Bench } from "tinybench";
import { handleOutline, handleSection } from "../src/router.js";
import { SessionManager } from "../src/session/sessionManager.js";
import { outlineEntries } from "../tests/helpers/csv.js";
import type { Envelope } from "../src/types.js";

const CORPUS = resolve("bench/corpus");
const MANIFEST = `${CORPUS}/manifest.json`;
if (!existsSync(MANIFEST)) {
  throw new Error(`缺少 ${MANIFEST}：先跑 npm run bench:gen（静默跳过的守卫比没有守卫更糟）`);
}
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { scale: number };
if (manifest.scale !== 1) throw new Error(`基准腿只认 scale=1 的语料，当前 scale=${manifest.scale}`);

const STRUCTURED = `${CORPUS}/structured-chapters.md`;
const PROSE = `${CORPUS}/flat-prose.md`;

const sessions = new SessionManager({ configPath: resolve("bench/.absent-config.json") });
const structureOf = (env: Envelope) => (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;

const coldOutline = await handleOutline({ path: STRUCTURED }, sessions);
const coldProse = await handleOutline({ path: PROSE }, sessions);
const sid = coldOutline.session_id;
const proseSid = coldProse.session_id;
/**
 * 中等规模节的取点：**在"有子节"的候选里按 token_estimate 取中位数**，不写死区间。
 * 写死数字是口径绑定的：裁定 23 换成折算后，原区间 300~3000 一条都选不中（实测候选最小值已是 3000），
 * target 变 undefined → 任务内抛错 → tinybench 结果没有 mean，守卫只报一句 toFixed 崩溃，很难查。
 * 意图不变：太小只剩函数调用开销，太大单次切片会淹没"每次请求重付的固定成本"。
 */
const candidates = outlineEntries(structureOf(coldOutline)).filter((e) => e.children_count > 0);
if (candidates.length === 0) throw new Error("语料里没有带子节的条目：稳态腿无从取点");
const target = candidates.sort((a, b) => a.token_estimate - b.token_estimate)[Math.floor(candidates.length / 2)];
const proseEntry = outlineEntries(structureOf(coldProse))[0];
/** 翻页用例的游标点：取上一窗的真实边界（裁定 22⑤：它就是行号），写死条数会随载体失真 */
const pagedFromLine =
  (coldOutline.payload as { structure: { next_outline_from_line: number | null } }).structure.next_outline_from_line ??
  1;

const bench = new Bench({ time: 500, warmupTime: 100 });

// 标题腿的取点有效性：语料里若这个标题不唯一，命中的会是"回候选"那条路径，量的就不是同一条腿了
{
  const probe = await handleSection(
    { heading: target.title, path: STRUCTURED, session_id: sid, doc_version: coldOutline.doc_version! },
    sessions,
  );
  if (probe.mode === "plain_text")
    throw new Error(`标题腿取点无效：heading="${target.title}" 在 ${STRUCTURED} 里没有唯一命中，稳态守卫无从比对`);
}

bench
  .add("outline_structured_hot", async () => {
    await handleOutline({ path: STRUCTURED, session_id: sid }, sessions);
  })
  .add("outline_paged_hot", async () => {
    await handleOutline(
      { path: STRUCTURED, session_id: sid, outline_from_line: pagedFromLine, doc_version: coldOutline.doc_version! },
      sessions,
    );
  })
  .add("outline_degraded_hot", async () => {
    await handleOutline({ path: PROSE, session_id: proseSid }, sessions);
  })
  .add("section_full_hot", async () => {
    await handleSection(
      { line: target.line_range[0], doc_version: coldOutline.doc_version!, path: STRUCTURED, session_id: sid },
      sessions,
    );
  })
  // 裁定 24 的标题腿：`heading` 会把全量节点各归一一次形态（O(节数)），这条腿守的就是它别悄悄退化
  .add("section_heading_hot", async () => {
    await handleSection(
      { heading: target.title, path: STRUCTURED, session_id: sid, doc_version: coldOutline.doc_version! },
      sessions,
    );
  })
  .add("section_chunk_hot", async () => {
    await handleSection(
      { line: proseEntry.line_range[0], doc_version: coldProse.doc_version!, path: PROSE, session_id: proseSid },
      sessions,
    );
  });

await bench.run();

if (process.argv.includes("--json")) {
  const out: Record<
    string,
    { mean_ms: number; p75_ms: number; p99_ms: number; hz: number; rme_pct: number; samples: number }
  > = {};
  for (const t of bench.tasks) {
    const r = t.result;
    if (!r) throw new Error(`任务 ${t.name} 无结果：tinybench 未跑成`);
    out[t.name] = {
      mean_ms: +r.mean.toFixed(4),
      p75_ms: +r.p75.toFixed(4),
      p99_ms: +r.p99.toFixed(4),
      hz: Math.round(r.hz),
      rme_pct: +r.rme.toFixed(2),
      samples: r.samples.length,
    };
  }
  console.log(JSON.stringify(out));
} else {
  console.table(bench.table());
}
