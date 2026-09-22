/**
 * 稳态（热身后）基准腿（裁定 18：耗时面两条腿都要）。
 *
 * 与 `check:perf` 的分工：那条守**冷启动与一次性墙钟**（独立子进程、3 轮中位数，故意不热身——
 * 大纲首调含词表构建，被热身洗掉就失去了意义）；本条守**每次请求都要重付的固定开销**
 * （截窗、行式渲染、信封组装、正文切片），热身后的均值与离散度由 tinybench 统计。
 * 数字只作参考打印，判定口径与阈值见 IMPL H3；语料缺失一律硬报错，不静默跳过。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bench, describe } from "vitest";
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
const sid = coldOutline.session_id!;
// 取一个中等规模且带子节的节做正文热路径：太大会让单次调用的解析淹没固定开销
const target = outlineEntries(structureOf(coldOutline)).find((e) => e.children_count > 0 && e.token_estimate > 300 && e.token_estimate < 3000)!;
const proseSid = coldProse.session_id!;
const proseEntry = outlineEntries(structureOf(coldProse))[0]!;

describe("大纲热路径（解析命中 ⇒ 只剩截窗 + 行式渲染 + 信封组装）", () => {
  bench("结构化文档：再出一份首窗", async () => {
    await handleOutline({ path: STRUCTURED, session_id: sid }, sessions);
  });
  bench("翻页续读（第二窗起，只付窗口成本）", async () => {
    await handleOutline({ path: STRUCTURED, session_id: sid, outline_offset: 31 }, sessions);
  });
  bench("降级散文：再出一份首窗", async () => {
    await handleOutline({ path: PROSE, session_id: proseSid }, sessions);
  });
});

describe("正文热路径（切片 + 面包屑 + token 估算）", () => {
  bench(`读一整节（${target.section_id}）`, async () => {
    await handleSection({ section_id: target.section_id, session_id: sid }, sessions);
  });
  bench("降级段落组", async () => {
    await handleSection({ section_id: proseEntry.section_id, session_id: proseSid }, sessions);
  });
});
