/**
 * 棘轮基线：init 冷启动建基线（lint 上限按 G7 = 实测 + 10），tighten 只向下写。
 * 基线文件自描述（tool_version／扫描参数一并写入），换工具版本或改扫描范围时必须重建，
 * 否则"警告数可比"这个前提就不成立了。
 * init 护栏（2026-10-09，台账 P1-12）：init 曾是随时可重跑、无护栏的变松后门——违规堆积后
 * 跑 init 会把基线重写为"实测 + 缓冲"再与违规同笔提交。现与既有基线对账，任一维度变松即中止；
 * 唯一放行是 --force 且测量环境（tool_version/scan_args）确已变更（换 ESLint 大版本重建是
 * init 的合法用途）。手改基线 JSON 绕过本护栏的另一条路，由 check 里的 baseline-integrity
 * 守卫（工作区基线不得松于 HEAD 基线）兜住。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  baselineShapeErrors,
  initVerdict,
  normalizeDupPercentage,
  parseEslintJsonReport,
  resolveEslintBin,
} from "./predicates.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LINT_BASE = join(ROOT, "gate/lint_baseline.json");
const DUP_BASE = join(ROOT, "gate/dup_baseline.json");
/** G7：警告上限不锁 0，留 10 条缓冲——零容忍曾被开发者退回 */
const WARN_BUFFER = 10;
/** 同一偏好的重复代码版：三维各留小缓冲（0 容忍会让"任何两行相似"都拦提交，第一天就被绕过） */
const DUP_BUFFER = { clones: 2, lines: 30, percentage: 0.5 };

const eslintVersion = () =>
  `v${JSON.parse(readFileSync(join(ROOT, "node_modules/eslint/package.json"), "utf8")).version}`;

function measureLint() {
  const eslintBin = resolveEslintBin(ROOT);
  if (!eslintBin) throw new Error("未安装 ESLint（无法定位 node_modules/eslint 入口）");
  // ESLint 有 error 时退出码为 1，但 stdout 仍是合法 JSON 报告——与 lint-count.mjs 同一处置：
  // 报告在就用它（init 的"errors 先改掉"友好报错才可达），报告不在才算进程本身失败。
  let stdout;
  let execErr = null;
  try {
    stdout = execFileSync(process.execPath, [eslintBin, ".", "-f", "json"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 << 20,
    });
  } catch (e) {
    stdout = typeof e.stdout === "string" ? e.stdout : "";
    execErr = e;
  }
  const reports = parseEslintJsonReport(stdout);
  if (!reports) throw execErr ?? new Error("ESLint 未输出合法 JSON 报告");
  return {
    errors: reports.reduce((s, r) => s + r.errorCount, 0),
    warnings: reports.reduce((s, r) => s + r.warningCount, 0),
  };
}

const measureDup = () =>
  JSON.parse(execFileSync(process.execPath, ["gate/dup-count.mjs", "--print"], { cwd: ROOT, encoding: "utf8" }));

const readBaseline = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);

function init() {
  const force = process.argv.includes("--force");
  const { errors, warnings } = measureLint();
  if (errors) {
    console.error(`棘轮 init 中止：当前有 ${errors} 条 error。error 不进棘轮（G19），须先改掉。`);
    process.exit(1);
  }
  const dup = measureDup();
  const tool = eslintVersion();
  const lint = {
    max_warnings: warnings + WARN_BUFFER,
    measured_warnings: warnings,
    tool_version: tool,
    scan_args: "eslint .",
  };
  const dupBase = {
    clones: dup.clones + DUP_BUFFER.clones,
    lines: dup.lines + DUP_BUFFER.lines,
    percentage: normalizeDupPercentage(dup.percentage + DUP_BUFFER.percentage),
    measured: dup,
    tool_version: dup.tool_version,
    scan_args: "src --min-tokens 50（排除测试）",
  };
  /**
   * 变松护栏：init 写出的总是"实测 + 缓冲"，而 tighten 会把基线压到实测值——护栏缺位时
   * 任何一次 init 重跑都把压下来的余量又抬回去。冷启动（基线不存在）不在护栏射程内。
   */
  const { loose, envChanged } = initVerdict([
    { label: "lint", dims: ["max_warnings"], before: readBaseline(LINT_BASE), after: lint },
    { label: "重复代码", dims: ["clones", "lines", "percentage"], before: readBaseline(DUP_BASE), after: dupBase },
  ]);
  if (loose.length && !(force && envChanged)) {
    console.error(
      `棘轮 init 中止：新基线比既有基线松，拒绝重写——\n  - ${loose.join("\n  - ")}` +
        `\n收紧请用 pnpm run ratchet:tighten；换工具大版本后的合法重建须带 --force（且 tool_version 须确已变更）。`,
    );
    process.exit(1);
  }
  if (loose.length) {
    console.warn(`棘轮 init：测量环境已变更且带 --force，放行变松重建——\n  - ${loose.join("\n  - ")}`);
  }
  writeFileSync(LINT_BASE, `${JSON.stringify(lint, null, 2)}\n`);
  writeFileSync(DUP_BASE, `${JSON.stringify(dupBase, null, 2)}\n`);
  console.log(
    `基线已建：lint warn 上限 ${lint.max_warnings}（实测 ${warnings} + 缓冲 ${WARN_BUFFER}）；` +
      `重复 ${dup.clones} 块/${dup.lines} 行/${dup.percentage}% → 上限 ${dupBase.clones}/${dupBase.lines}/${dupBase.percentage}%`,
  );
}

/** 只向下写：把当前实测写进基线，但任一维度不得低于既有值——棘轮的"棘"就是只能收紧不能放松 */
function tighten() {
  if (!existsSync(LINT_BASE) || !existsSync(DUP_BASE)) {
    console.error("棘轮 tighten：基线不存在，请先 node gate/ratchet.mjs init");
    process.exit(1);
  }
  const lint = JSON.parse(readFileSync(LINT_BASE, "utf8"));
  const dup = JSON.parse(readFileSync(DUP_BASE, "utf8"));
  /**
   * 阈值形态硬校验（2026-10-09 对抗审查补）：字符串/缺字段的基线经 Math.min 会产出 NaN
   * 并随 JSON.stringify 落成 null，把损坏写实——先拦。损坏基线的修复路径是人工核对后 init 重建
   * （init 写出的恒为合法数值；其变松护栏对无数字可比维度不落阻，但提交时 baseline-integrity
   * 会与 HEAD 数值对账，借损坏抬上限仍会被拦）。
   */
  const badShape = [
    ...baselineShapeErrors(lint, ["max_warnings"]).map((d) => `lint ${d}`),
    ...baselineShapeErrors(dup, ["clones", "lines", "percentage"]).map((d) => `dup ${d}`),
  ];
  if (badShape.length) {
    console.error(`棘轮 tighten 中止：基线阈值字段缺失或非有限数字——\n  - ${badShape.join("\n  - ")}`);
    process.exit(1);
  }
  const now = { ...measureLint(), ...measureDup() };
  /**
   * 先校验测量环境再收紧（门禁设计 §4，2026-10-06 补，门禁假绿面 §二-5）：基线数字只在同一
   * 工具版本、同一扫描参数下可比；且 tighten **不得刷新 tool_version/scan_args 戳**——戳只在
   * init 时写，否则"基线是在旧版工具下量的"这条信息会被抹平（此前 tighten 主动刷新，已拆）。
   */
  const stale = [];
  if (lint.tool_version !== eslintVersion())
    stale.push(`lint tool_version 基线 ${lint.tool_version} / 当前 ${eslintVersion()}`);
  if (lint.scan_args !== "eslint .") stale.push(`lint scan_args 基线 "${lint.scan_args}"`);
  if (dup.tool_version !== now.tool_version)
    stale.push(`dup tool_version 基线 ${dup.tool_version} / 当前 ${now.tool_version}`);
  if (dup.scan_args !== "src --min-tokens 50（排除测试）") stale.push(`dup scan_args 基线 "${dup.scan_args}"`);
  if (stale.length) {
    console.error(
      `棘轮 tighten 中止：基线测量环境已与当前不符——\n  - ${stale.join("\n  - ")}\n请执行 pnpm run ratchet:init 重建基线。`,
    );
    process.exit(1);
  }
  const next = {
    ...lint,
    max_warnings: Math.min(lint.max_warnings, Math.max(now.warnings, 0)),
    measured_warnings: now.warnings,
  };
  const nextDup = {
    ...dup,
    clones: Math.min(dup.clones, now.clones),
    lines: Math.min(dup.lines, now.lines),
    percentage: Math.min(dup.percentage, normalizeDupPercentage(now.percentage)),
  };
  writeFileSync(LINT_BASE, `${JSON.stringify(next, null, 2)}\n`);
  writeFileSync(DUP_BASE, `${JSON.stringify(nextDup, null, 2)}\n`);
  console.log(
    `棘轮收紧：warn 上限 ${lint.max_warnings} → ${next.max_warnings}；重复块 ${dup.clones} → ${nextDup.clones}`,
  );
}

const cmd = process.argv[2];
if (cmd !== "init" && cmd !== "tighten") {
  console.error("用法：node gate/ratchet.mjs init [--force]|tighten");
  process.exit(2);
}
try {
  cmd === "init" ? init() : tighten();
} catch (e) {
  console.error(`棘轮操作失败：${e instanceof Error ? e.message.split("\n").slice(-3).join("\n") : String(e)}`);
  process.exit(1);
}
