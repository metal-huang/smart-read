/**
 * 稳态（热身后）基准测试项（裁定 18 的第二类检查项；判定见 bench/verify-perf.ts）。
 *
 * 为什么不用 `vitest bench`：它的 bench 模式在 3.2.7 上拿不到机器可读结果
 * （`--reporter=json` 配 `--outputFile` / `--outputFile.json` 都不落文件），
 * 而它底层就是 tinybench——直接用原生 API，统计量一个不少（hz/mean/p75/p99/rme/samples），
 * 人类表格由 `Bench.table()` 出，守卫要的数据走 `--json` 标准输出。
 * 只有一处代价：tinybench 目前是 vitest 的传递依赖，本文件直接 import 它（见 IMPL H3 §5）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Bench } from "tinybench";
import { handleOutline, handleSection } from "../src/router.js";
import { Runtime } from "../src/runtime.js";
import { outlineEntries } from "../tools/csv.js";
import type { Envelope } from "../src/types.js";

const CORPUS = resolve("bench/corpus");
const MANIFEST = `${CORPUS}/manifest.json`;
if (!existsSync(MANIFEST)) {
  throw new Error(`缺少 ${MANIFEST}：先跑 npm run bench:gen（静默跳过的守卫比没有守卫更糟）`);
}
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { scale: number };
if (manifest.scale !== 1) throw new Error(`基准测试项只认 scale=1 的语料，当前 scale=${manifest.scale}`);

const STRUCTURED = `${CORPUS}/structured-chapters.md`;
const PROSE = `${CORPUS}/flat-prose.md`;

const rt = new Runtime({ configPath: resolve("bench/.absent-config.json") });
const structureOf = (env: Envelope) => (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;

const coldOutline = await handleOutline({ path: STRUCTURED }, rt);
const coldProse = await handleOutline({ path: PROSE }, rt);
/**
 * 中等规模节的取点：**在"有子节"的候选里按 token_estimate 取中位数**，不写死区间。
 * 写死数字是口径绑定的：裁定 23 换成折算后，原区间 300~3000 一条都选不中（实测候选最小值已是 3000），
 * target 变 undefined → 任务内抛错 → tinybench 结果没有 mean，守卫只报一句 toFixed 崩溃，很难查。
 * 意图不变：太小只剩函数调用开销，太大单次切片会淹没"每次请求重付的固定成本"。
 */
const candidates = outlineEntries(structureOf(coldOutline)).filter((e) => e.children_count > 0);
if (candidates.length === 0) throw new Error("语料里没有带子节的条目：稳态测试项无从取点");
const target = candidates.sort((a, b) => a.token_estimate - b.token_estimate)[Math.floor(candidates.length / 2)];
const proseEntry = outlineEntries(structureOf(coldProse))[0];
/**
 * 翻页那条测试项载体（2026-10-06 台账「五条恒绿」条 3 治本）。根因：旧取点 `next_outline_from_line ?? 1`
 * 依赖被测行为——裁定 22 双闸把首窗预算放大到一窗装完整份骨架后，structured 语料的游标恒为
 * null（守卫里 full_outline_windows 钉的就是 exact 1），翻页那条测试项退化成与 outline_structured_hot
 * 同一条代码路径空转。故翻页那条测试项改用自建多窗载体：2500 个二层节折叠线折不动（前两层即全部），
 * 目录文本约 90 KB，40 KB 主闸必咬出多窗。文件写进 gitignore 的 bench/corpus/（gen-corpus 只
 * 覆盖自己 manifest 里的形状，不清场）。基线随载体更换于同日现测重钉，见 verify-perf HOT_BASELINE。
 */
const PAGED = `${CORPUS}/paged-skeleton.md`;
{
  const parts: string[] = ["# 手册\n"];
  for (let i = 0; i < 2500; i++) parts.push(`## 节${i}\n\n第 ${i} 节的正文。\n`);
  writeFileSync(PAGED, parts.join("\n"), "utf8");
}
const coldPaged = await handleOutline({ path: PAGED }, rt);
/** 翻页那条测试项取点：上一窗的真实边界（裁定 22⑤：游标就是行号），写死条数会随载体失真 */
const pagedFromLine = (coldPaged.payload as { structure: { next_outline_from_line: number | null } }).structure
  .next_outline_from_line;
// 「这一项确实在翻页」的断言：游标为 null 说明载体一窗装完（载体或双闸口径变了），
// 继续测只会再造一条空转的测试项——宁可起跑即报错，不要恒绿的假哨兵
if (pagedFromLine === null)
  throw new Error("翻页那条测试项取点无效：多窗载体首窗未截断（next_outline_from_line 为 null），稳态守卫无从比对");

const bench = new Bench({ time: 500, warmupTime: 100 });

// 标题匹配那条测试项的取点有效性：语料里若这个标题不唯一，命中的会是"回候选"那条路径，量的就不是同一项了
{
  const probe = await handleSection(
    { heading: target.title, path: STRUCTURED, doc_version: coldOutline.doc_version! },
    rt,
  );
  if (probe.structure_level === "none")
    throw new Error(
      `标题匹配那条测试项取点无效：heading="${target.title}" 在 ${STRUCTURED} 里没有唯一命中，稳态守卫无从比对`,
    );
}

bench
  .add("outline_structured_hot", async () => {
    await handleOutline({ path: STRUCTURED }, rt);
  })
  .add("outline_paged_hot", async () => {
    await handleOutline({ path: PAGED, outline_from_line: pagedFromLine, doc_version: coldPaged.doc_version! }, rt);
  })
  .add("outline_degraded_hot", async () => {
    await handleOutline({ path: PROSE }, rt);
  })
  .add("section_full_hot", async () => {
    await handleSection(
      { section_line: target.line_range[0], doc_version: coldOutline.doc_version!, path: STRUCTURED },
      rt,
    );
  })
  // 裁定 24 的标题匹配那条测试项：`heading` 会把全量节点各归一一次形态（O(节数)），这一项守的就是它别悄悄退化
  .add("section_heading_hot", async () => {
    await handleSection({ heading: target.title, path: STRUCTURED, doc_version: coldOutline.doc_version! }, rt);
  })
  .add("section_chunk_hot", async () => {
    await handleSection(
      { section_line: proseEntry.line_range[0], doc_version: coldProse.doc_version!, path: PROSE },
      rt,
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
