/**
 * 并行 check runner（G6：各项无依赖，Promise.all 起子进程，输出先各自缓冲再分组打印——
 * 交错输出会让人无法判断哪条失败，串行则把墙钟叠起来）。
 * 档位：--fast（钩子用，秒级）／--full（里程碑收尾，含构建与 knip 与性能守卫）。
 * 文档快速通道（G16）：暂存区只含文档时只跑格式与提交信息，本仓过半提交是 docs，否则每次等全量测试。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const FULL = argv.includes("--full");
const STAGED = argv.includes("--staged");

function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, shell: process.platform === "win32" });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
  });
}

const npm = (script) => ["npm", ["run", "--silent", script]];

/** 暂存区是否只含文档（G16 的判据只看 git，不看内容） */
async function docsOnly() {
  if (!STAGED) return false;
  const { code, out } = await run("git", ["diff", "--cached", "--name-only"]);
  if (code !== 0) return false;
  const files = out.split("\n").filter(Boolean);
  return files.length > 0 && files.every((f) => f.startsWith("docs/") || f.endsWith(".md"));
}

const DOC_CHECKS = [
  ["脏区守护（冲突标记与行尾空白）", "git", ["diff", "--check", "--cached"]],
  ["依赖白名单 R3", "node", ["gate/deps-allowlist.mjs"]],
];

const FAST_CHECKS = [
  ["脏区守护（冲突标记与行尾空白）", "git", ["diff", "--check", "--cached"]],
  ["依赖白名单 R3", "node", ["gate/deps-allowlist.mjs"]],
  ["lint 计数对基线", "node", ["gate/lint-count.mjs"]],
  ["重复代码计数对基线", "node", ["gate/dup-count.mjs"]],
  ["类型检查（含 tests/bench）", ...npm("typecheck")],
  ["全量测试", ...npm("test")],
];

const FULL_EXTRA = [
  ["构建", ...npm("build")],
  ["性能守卫", "node", ["bench/verify-perf.ts"]],
  ...(existsSync(`${ROOT}node_modules/knip`) ? [["死代码 knip", "npx", ["knip"]]] : []),
];

async function main() {
  const docsOnlyMode = await docsOnly();
  const plan = docsOnlyMode ? DOC_CHECKS : [...FAST_CHECKS, ...(FULL ? FULL_EXTRA : [])];
  console.log(docsOnlyMode ? "检查（文档快速通道，G16）" : `检查（${FULL ? "全量" : "快速"}档）：${plan.length} 项并行`);

  const results = await Promise.all(plan.map(async ([label, cmd, args]) => ({ label, ...(await run(cmd, args)) })));
  let failed = 0;
  for (const r of results) {
    const ok = r.code === 0;
    if (!ok) failed++;
    console.log(`\n${ok ? "✓" : "✗"} ${r.label}`);
    if (r.out && (!ok || FULL)) console.log(r.out.split("\n").slice(0, 40).map((l) => `    ${l}`).join("\n"));
  }
  console.log(`\n${failed ? `失败 ${failed}/${plan.length} 项` : `全部 ${plan.length} 项通过 ✓`}`);
  process.exit(failed ? 1 : 0);
}

main();
