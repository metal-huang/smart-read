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
const listStaged = (extraArgs) =>
  run("git", ["-c", "core.quotePath=false", "diff", "--cached", "--name-only", ...(extraArgs ?? [])]);

const stagedCodeFiles = async () => {
  const { out } = await listStaged(["--diff-filter=ACM"]);
  return out.split("\n").filter((f) => /\.(ts|mjs|json)$/.test(f) && !f.startsWith("docs/"));
};

/** G3：格式只对暂存的新代码较真，绝不做全量格式检查（无全局格式基线，进链即红） */
const checkFormatStaged = async () => {
  const targets = await stagedCodeFiles();
  if (!targets.length) return { code: 0, out: "暂存区无代码类文件，跳过格式检查" };
  return run("npx", ["prettier", "--check", ...targets]);
};

/** G16：暂存区只含文档时走快速通道——本仓过半提交是 docs，每次等全量测试就没人还会小步提交 */
const docsOnly = async () => {
  if (!STAGED) return false;
  const { out } = await listStaged();
  const files = out.split("\n").filter(Boolean);
  return files.length > 0 && files.every((f) => f.startsWith("docs/") || f.endsWith(".md"));
};

/**
 * 性能守卫的确定性腿（G20 第三次拍板：钩子里只放这一条）。
 * 只在改动真能影响它时才跑——文档提交与无关目录的改动不付这 4 秒（G16 同一条理由）；
 * 语料缺失时它自己硬报错（静默跳过的守卫比没有守卫更糟，G25），提示跑 bench:gen。
 */
const GUARD_PATHS = /^src\/(config\.ts|pipeline\/)|^bench\/|^tests\/unit\/outlineRender/;
const guardNeeded = async () => {
  if (!STAGED) return true;
  const { out } = await listStaged();
  return out
    .split("\n")
    .filter(Boolean)
    .some((f) => GUARD_PATHS.test(f));
};
const GUARD_DET = {
  label: "性能守卫·确定性腿",
  serial: true,
  fn: async () =>
    (await guardNeeded())
      ? run("npx", ["tsx", "bench/verify-perf.ts", "--deterministic"])
      : { code: 0, out: "暂存改动未触及预算/呈现/度量面，跳过确定性腿" },
};

/** 检查项：fn 存在则用它（要读暂存区），否则跑 cmd/args；advisory 只报告不拦；serial 独占串行 */
const CORE = [
  { label: "脏区守护（冲突标记与行尾空白）", cmd: "git", args: ["diff", "--check", "--cached"] },
  { label: "依赖白名单 R3", cmd: "node", args: ["gate/deps-allowlist.mjs"] },
  { label: "lint 计数对基线", cmd: "node", args: ["gate/lint-count.mjs"] },
  { label: "重复代码计数对基线", cmd: "node", args: ["gate/dup-count.mjs"] },
];
const FORMAT = { label: "定向格式检查（仅暂存文件）", fn: checkFormatStaged };
const TYPED = { label: "类型检查（含 tests/bench）", cmd: "npm", args: ["run", "--silent", "typecheck"] };
const TEST = { label: "全量测试", cmd: "npm", args: ["run", "--silent", "test"] };
const BUILD = { label: "构建", cmd: "npm", args: ["run", "--silent", "build"] };
const GUARD = { label: "性能守卫（独占串行）", cmd: "npm", args: ["run", "--silent", "check:perf"], serial: true };
/** 存量 9 处死导出全在别人正在改的 src 文件里，清退前不拦；清完去掉 advisory 转严 */
const KNIP = { label: "死代码 knip（存量未清，暂只报告）", cmd: "npx", args: ["knip"], advisory: true };

const TIERS = {
  fast: [...CORE, FORMAT],
  check: [...CORE, FORMAT, TYPED, TEST, GUARD_DET],
  /** 全量档跑整套守卫（已含确定性断言），不再单独挂一次确定性腿 */
  full: [...CORE, FORMAT, TYPED, TEST, BUILD, KNIP, GUARD],
};

async function main() {
  const docs = await docsOnly();
  const plan = docs ? [CORE[0], FORMAT] : TIERS[TIER];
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
    console.log(`\n${ok ? "✓" : item.advisory ? "⚠（只报告，不拦）" : "✗"} ${item.label}`);
    if (r.out && (!ok || TIER === "full"))
      console.log(
        r.out
          .split("\n")
          .slice(0, 40)
          .map((l) => `    ${l}`)
          .join("\n"),
      );
    return ok || item.advisory ? 0 : 1;
  };

  const failedParallel = await Promise.all(parallel.map(one));
  const failedSerial = [];
  for (const item of serial) failedSerial.push(await one(item));
  const failed = [...failedParallel, ...failedSerial].reduce((s, n) => s + n, 0);
  console.log(`\n${failed ? `失败 ${failed}/${plan.length} 项` : `全部 ${plan.length} 项通过 ✓`}`);
  process.exit(failed ? 1 : 0);
}

/** knip 未装时把该项从档位里摘掉，而不是让整个 runner 报错——基线缺失由 lint-count 自己硬报错 */
if (!existsSync(`${ROOT}node_modules/knip`)) {
  for (const list of Object.values(TIERS)) {
    const i = list.indexOf(KNIP);
    if (i >= 0) list.splice(i, 1);
  }
}

main();
