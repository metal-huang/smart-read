/**
 * lint 计数对基线（门禁设计 §3 棘轮一 / §4 规则分层 / G30④ 豁免必须带理由）。
 * 分级口径（G18、G19）：error 一律拦提交（含三条红线规则），warn 走棘轮——存量不返工。
 * ESLint 未装时**硬报错**，绝不静默跳过：静默跳过的守卫等于没有守卫（G21 的教训）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BASELINE = `${ROOT}gate/lint_baseline.json`;

/**
 * 豁免审计：src 里的任何 `eslint-disable` 注释都必须**点名规则**且带 " -- 理由"（G13/G30④；
 * 2026-10-06 收紧，门禁假绿面 §一-3）。此前只匹配含 smart-read/ 的注释——文件顶一行
 * `/* eslint-disable *\/`（不带规则名）不在视野内，而它会把三条红线在该文件整体关掉；
 * `reportUnusedDisableDirectives` 只在文件本来零问题时才咬它，有任一告警它就成"已使用"。
 * 取名必须关 core.quotePath（同 check.mjs listStaged，IMPL 总账 §3.7）：git 默认把非 ASCII
 * 路径转义成 "\346…"，那种名字既读不到文件也让整条审计崩掉。引号开头项出现即硬报错，
 * 不静默跳过——静默跳过的守卫等于没有守卫。
 */
function auditDisableComments() {
  const files = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "src"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const quoted = files.filter((f) => f.startsWith('"'));
  if (quoted.length) {
    console.error(
      `lint 检查：git ls-files 仍输出了转义路径（quotePath 未生效？），拒绝继续：\n  - ${quoted.join("\n  - ")}`,
    );
    process.exit(1);
  }
  const bad = [];
  for (const rel of files) {
    readFileSync(`${ROOT}${rel}`, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const m = line.match(/eslint-disable(?:-next-line|-line)?\b([^\n]*)/);
        if (!m) return;
        const rest = (m[1] ?? "").replace(/\*\/\s*$/, ""); // 剥块注释收尾的星号斜杠
        const rulesPart = rest.split("--")[0].trim();
        if (!rulesPart) {
          bad.push(`${rel}:${i + 1}  未点名规则的 blanket disable  ${line.trim()}`);
          return;
        }
        if (!/--\s*\S/.test(rest)) bad.push(`${rel}:${i + 1}  豁免未写理由  ${line.trim()}`);
      });
  }
  return bad;
}

function run() {
  if (!existsSync(`${ROOT}node_modules/eslint`)) {
    console.error("lint 检查：未安装 ESLint（门禁批 3 的产物）。拒绝以「跳过」冒充通过。");
    process.exit(1);
  }
  if (!existsSync(BASELINE)) {
    console.error(`lint 检查：缺基线文件 gate/lint_baseline.json。首跑请执行：node gate/ratchet.mjs init`);
    process.exit(1);
  }

  // ESLint 有 error 时退出码为 1，但 stdout 仍是合法 JSON 报告——那是正常对账路径，不是进程崩溃。
  // 只有「stdout 不是报告 JSON」（配置坏了、二进制没了、进程被信号杀掉）才算 ESLint 本身失败。
  let json;
  try {
    json = execFileSync("npx", ["eslint", ".", "-f", "json"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 << 20,
      shell: process.platform === "win32", // npx 在 Windows 上是 .cmd，直调 ENOENT
    });
  } catch (e) {
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    if (stdout.trimStart().startsWith("[")) {
      json = stdout; // 正常跑完且有 error：交给下面的基线对账说人话
    } else {
      const detail = (typeof e.stderr === "string" && e.stderr.trim()) || e.message || "";
      console.error("lint 检查：ESLint 进程本身失败（不是有告警，是没跑完）——");
      console.error(`  退出码：${e.status ?? e.code ?? "未知"}`);
      if (detail) console.error(`  stderr：${detail.trim().split("\n").slice(0, 5).join("\n  ")}`);
      console.error("  先让 `npx eslint .` 能裸跑通，再谈基线对账。");
      process.exit(1);
    }
  }
  const reports = JSON.parse(json);
  const errors = reports.reduce((s, r) => s + r.errorCount, 0);
  const warnings = reports.reduce((s, r) => s + r.warningCount, 0);
  const { max_warnings: max } = JSON.parse(readFileSync(BASELINE, "utf8"));

  const missingReason = auditDisableComments();
  const failures = [];
  if (errors) failures.push(`error ${errors} 条（含红线规则，一律拦提交）`);
  if (warnings > max) failures.push(`warn ${warnings} 条 > 基线上限 ${max} 条`);
  if (missingReason.length) failures.push(`disable 注释不合规（未点名规则或未写理由）${missingReason.length} 处`);

  for (const line of missingReason) console.error(`  · 不合规：${line}`);
  console.log(`lint：error ${errors}｜warn ${warnings}（上限 ${max}）`);
  if (failures.length) {
    console.error(`lint 检查失败：\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log("lint 检查通过 ✓");
}

run();
