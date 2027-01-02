/**
 * 三档并行检查 runner（§3 表 / G6 / G16 / G20）。
 * G6：各项无依赖 ⇒ 并行跑，输出先各自缓冲、结束后按项分组打印（交错输出没法判断谁失败）。
 * G20 之后例外：性能守卫独占串行——耗时判定期间不许与别的检查抢 CPU，首跑实测并行会把它
 *      自己顶到"离散度超 5% ⇒ 本轮数不可信"，那是误红不是回归。
 * 档位：fast（秒级，钩子的第一层）／check（默认，含类型检查与全量测试）／full（+构建+守卫+knip）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyBaselineResult,
  formatCheckSummary,
  guardedSrcModules,
  isGuardTrigger,
  selectCheckPlanKind,
  STAGED_NAME_ARGS,
} from "./predicates.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const TIER = argv.includes("--full") ? "full" : argv.includes("--fast") ? "fast" : "check";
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

/**
 * git 默认会把非 ASCII 路径转义成 "\346\226\207…"（core.quotePath），那样既不以 docs/ 开头
 * 也喂不进 prettier——本仓大量中文文件名，首次实跑 G16 快速通道就是这样静默失效的（实测）。
 * 所有列文件的地方一律关掉转义。
 */
const listStaged = (extraArgs) => run("git", [...STAGED_NAME_ARGS, ...(extraArgs ?? [])]);

const stagedCodeFiles = async () => {
  const { out } = await listStaged(["--diff-filter=ACM"]);
  return out.split("\n").filter((f) => /\.(ts|mjs|json)$/.test(f) && !f.startsWith("docs/"));
};

/** G3：格式只对暂存的新代码较真，绝不做全量格式检查（无全局格式基线，进链即红） */
const checkFormatStaged = async () => {
  const targets = await stagedCodeFiles();
  if (!targets.length) return { code: 0, out: "暂存区无代码类文件，跳过格式检查", skipped: true };
  return run("pnpm", ["exec", "prettier", "--check", ...targets]);
};

/**
 * G16：暂存区只含文档时走快速通道——本仓过半提交是 docs，每次等全量测试就没人还会小步提交。
 * 判据在 gate/predicates.mjs（2026-10-06 门禁假绿面 §一-1 改成路径来源；对抗复审 P1-3 提出为
 * 可测模块，测试在 tests/unit/gateChecks.test.ts）。
 */
const stagedFilesList = async () => {
  if (!STAGED) return [];
  const { out } = await listStaged();
  return out.split("\n").filter(Boolean);
};

/**
 * 性能守卫的确定性检查项（G20 第三次拍板：钩子里只放这一条）。
 * 只在改动真能影响它时才跑——文档提交与无关目录的改动不付这 4 秒（G16 同一条理由）；
 * 语料缺失时它自己硬报错（静默跳过的守卫比没有守卫更糟，G25），提示跑 bench:gen。
 * 触发名单反推在 gate/predicates.mjs（门禁假绿面 §一-2；复审 P1-3 提出为可测模块）。
 */
const GUARDED_SRC = guardedSrcModules(ROOT);
const guardNeeded = async () => {
  if (!STAGED) return true;
  const { out } = await listStaged();
  return out
    .split("\n")
    .filter(Boolean)
    .some((f) => isGuardTrigger(f, GUARDED_SRC));
};
const GUARD_DET = {
  label: "性能守卫·确定性检查项",
  serial: true,
  fn: async () =>
    (await guardNeeded())
      ? run("pnpm", ["exec", "tsx", "bench/verify-perf.ts", "--deterministic"])
      : { code: 0, out: "暂存改动未触及度量台 import 图覆盖的模块，跳过确定性检查项", skipped: true },
};

/**
 * 棘轮提醒口（2026-10-07）：基线只拦"超上限"，实测回落后基线留着的松口没人知道——
 * 从本项已跑出的计数行里抠实测值与上限对比（不重复跑 lint/jscpd），松了就提示收紧。
 * 返回 null 表示无松口或没抠到（格式变了宁可不提醒，也绝不误报）；只提示不判红。
 */
const lintLoose = (out) => {
  const m = out.match(/warn (\d+)（上限 (\d+)）/);
  return m && Number(m[1]) < Number(m[2]) ? `lint warn 实测 ${m[1]} < 上限 ${m[2]}` : null;
};
const dupLoose = (out) => {
  const m = out.match(/块 (\d+)（上限 (\d+)）｜行 (\d+)（(\d+)）｜重复率 ([\d.]+)%（([\d.]+)%）/);
  if (!m) return null;
  const gaps = [];
  if (Number(m[1]) < Number(m[2])) gaps.push(`块 实测 ${m[1]} < 上限 ${m[2]}`);
  if (Number(m[3]) < Number(m[4])) gaps.push(`行 实测 ${m[3]} < 上限 ${m[4]}`);
  if (Number(m[5]) < Number(m[6])) gaps.push(`重复率 实测 ${m[5]}% < 上限 ${m[6]}%`);
  return gaps.length ? `重复代码${gaps.join("；")}` : null;
};

/** 检查项：fn 存在则用它（要读暂存区），否则跑 cmd/args；advisory 只报告不拦；serial 独占串行 */
/**
 * 文档引用守卫（2026-10-07）：仓内 .md 不写指向本地草稿目录 `docs/backlog/` 的链接，
 * 引用条目只写条目名（AGENTS.md §3）。挂 CORE 的同时也进 G16 文档快速通道——
 * 这类问题恰好都长在 docs 提交里，快速通道漏了它这条约定就没有牙。
 */
const DOCLINKS = { label: "文档引用守卫（草稿目录不写链接）", cmd: "node", args: ["gate/doc-links.mjs"] };
/**
 * 基线完整性守卫（2026-10-09，台账 P1-12 第二层）：工作区棘轮基线不得松于 HEAD 基线。
 * 挂 CORE 的同时也进 G16 文档快速通道——lint-count/dup-count 读的是工作区基线文件，
 * 未提交的手改松基线同样会让计数对账放水，与本次提交暂存了什么无关。
 */
const BASELINE_GUARD = {
  label: "棘轮基线完整性（工作区不松于 HEAD）",
  fn: async () => classifyBaselineResult(await run("node", ["gate/baseline-integrity.mjs"])),
};
const CORE = [
  { label: "脏区守护（冲突标记与行尾空白）", cmd: "git", args: ["diff", "--check", "--cached"] },
  { label: "依赖白名单 R3", cmd: "node", args: ["gate/deps-allowlist.mjs"] },
  { label: "lint 计数对基线", cmd: "node", args: ["gate/lint-count.mjs"], loose: lintLoose },
  { label: "重复代码计数对基线", cmd: "node", args: ["gate/dup-count.mjs"], loose: dupLoose },
  { label: "fixture 哈希钉死", cmd: "node", args: ["gate/fixture-hashes.mjs"] },
  DOCLINKS,
  BASELINE_GUARD,
];
const FORMAT = { label: "定向格式检查（仅暂存文件）", fn: checkFormatStaged };
const TYPED = { label: "类型检查（含 tests/bench）", cmd: "pnpm", args: ["run", "--silent", "typecheck"] };
const TEST = { label: "全量测试", cmd: "pnpm", args: ["run", "--silent", "test"] };
const CONTRACT_PARITY = {
  label: "契约文档 parity",
  cmd: "pnpm",
  args: ["exec", "vitest", "run", "tests/integration/cli-mcp-parity.test.ts"],
};
const BUILD = { label: "构建", cmd: "pnpm", args: ["run", "--silent", "build"] };
const GUARD = { label: "性能守卫（独占串行）", cmd: "pnpm", args: ["run", "--silent", "check:perf"], serial: true };
/**
 * 依赖方向守卫（DESIGN src 分层与依赖方向守 · 批 4，2026-11-28）：dependency-cruiser 按真实解析
 * 的依赖图判定，补批 3.5 ESLint `no-restricted-imports` 的两条实测缺口——三层深子目录违规不报、
 * `await import(...)` 动态 import 绕过。进 check 与 full 两档（快速档不做全图解析，保持 8/8；
 * 2026-11-28 修：原只进 check、full 漏挂，full 现也跑；check:full 由 13 项变 14 项）。配置在
 * `.dependency-cruiser.cjs`，脚本 `check:deps`。
 */
const DEPS = {
  label: "依赖方向守卫·dependency-cruiser（环/任意深度/动态 import）",
  cmd: "pnpm",
  args: ["run", "--silent", "check:deps"],
};
/** 存量死导出已清退（2026-10-05），knip 转严：全量档零报告才放行 */
const KNIP = { label: "死代码 knip", cmd: "pnpm", args: ["exec", "knip"] };

const TIERS = {
  fast: [...CORE, FORMAT],
  check: [...CORE, FORMAT, TYPED, TEST, GUARD_DET, DEPS],
  /**
   * 全量档跑整套守卫（已含确定性断言），不再单独挂一次确定性检查项。
   * 2026-11-28 修：原漏 DEPS（依赖方向守卫）。AGENTS §4 定「full = check 再加构建/knip/完整性能守卫」，
   * 即 full 必须是 check 的超集。DEPS 加入后 full 也跑依赖方向守卫。
   */
  full: [...CORE, FORMAT, TYPED, TEST, DEPS, BUILD, KNIP, GUARD],
};

async function main() {
  const stagedFiles = await stagedFilesList();
  const planKind = selectCheckPlanKind(stagedFiles, STAGED);
  const docs = planKind !== "tier";
  const plan =
    planKind === "docs+parity"
      ? [CORE[0], DOCLINKS, BASELINE_GUARD, FORMAT, CONTRACT_PARITY]
      : planKind === "docs"
        ? [CORE[0], DOCLINKS, BASELINE_GUARD, FORMAT]
        : TIERS[TIER];
  const parallel = plan.filter((p) => !p.serial);
  const serial = plan.filter((p) => p.serial);
  console.log(
    docs
      ? `检查（文档快速通道 G16）：${plan.length} 项`
      : `检查（${TIER} 档）：${parallel.length} 项并行${serial.length ? ` + ${serial.length} 项独占串行` : ""}`,
  );

  const one = async (item) => {
    const r = item.fn ? await item.fn() : await run(item.cmd, item.args);
    const ok = r.code === 0;
    /** 跳过与通过必须长不一样（门禁假绿面 §二-6）：默认档静默跳过曾显示成 ✓，事后无法分辨"没跑"与"跑了通过" */
    const mark = r.skipped ? "⊘" : ok ? "✓" : item.advisory ? "⚠（只报告，不拦）" : "✗";
    console.log(`\n${mark} ${item.label}${r.skipped ? "（未触发）" : ""}`);
    if (r.out && (r.skipped || !ok || TIER === "full"))
      console.log(
        r.out
          .split("\n")
          .slice(0, 40)
          .map((l) => `    ${l}`)
          .join("\n"),
      );
    /** 提醒口：通过但有棘轮松口时提示收紧——不是门禁，不影响退出码 */
    const gap = ok && !r.skipped && item.loose ? item.loose(r.out) : null;
    if (gap) console.log(`    ⚠ ${gap}——基线高于实测，可跑 pnpm run ratchet:tighten 收紧（只提示不判红）`);
    return { failed: ok || item.advisory ? 0 : 1, skipped: r.skipped ? 1 : 0 };
  };

  const resultsParallel = await Promise.all(parallel.map(one));
  const resultsSerial = [];
  for (const item of serial) resultsSerial.push(await one(item));
  const all = [...resultsParallel, ...resultsSerial];
  const failed = all.reduce((s, r) => s + r.failed, 0);
  const skipped = all.reduce((s, r) => s + r.skipped, 0);
  console.log(`\n${formatCheckSummary(plan.length, failed, skipped)}`);
  process.exit(failed ? 1 : 0);
}

/**
 * knip 未装时硬报错，绝不把该项从档位里摘掉（2026-10-06，门禁假绿面 §二-4）——此前 splice 掉后
 * 照常打印"全部 N 项通过"，整项静默蒸发。与 lint-count/dup-count 同一纪律：拒绝以「跳过」冒充通过。
 */
if (TIERS[TIER].includes(KNIP) && !existsSync(`${ROOT}node_modules/knip`)) {
  console.error("检查中止：未安装 knip（G17 死代码检查在全量档）。拒绝以「跳过」冒充通过——请先 pnpm install。");
  process.exit(1);
}

main();
