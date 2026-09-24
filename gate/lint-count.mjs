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

/** 豁免审计：红线规则的 disable 注释必须带 " -- 理由"，否则视同随手绕过（G13/G30④） */
function auditDisableComments() {
  const files = execFileSync("git", ["ls-files", "src"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  const bad = [];
  for (const rel of files) {
    readFileSync(`${ROOT}${rel}`, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const m = line.match(/eslint-disable(?:-next-line|-line)?[^\n]*smart-read\/[^\n]*/);
        if (!m) return;
        if (!/--\s*\S/.test(m[0])) bad.push(`${rel}:${i + 1}  ${line.trim()}`);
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

  const json = execFileSync("npx", ["eslint", ".", "-f", "json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    shell: process.platform === "win32", // npx 在 Windows 上是 .cmd，直调 ENOENT
  });
  const reports = JSON.parse(json);
  const errors = reports.reduce((s, r) => s + r.errorCount, 0);
  const warnings = reports.reduce((s, r) => s + r.warningCount, 0);
  const { max_warnings: max } = JSON.parse(readFileSync(BASELINE, "utf8"));

  const missingReason = auditDisableComments();
  const failures = [];
  if (errors) failures.push(`error ${errors} 条（含红线规则，一律拦提交）`);
  if (warnings > max) failures.push(`warn ${warnings} 条 > 基线上限 ${max} 条`);
  if (missingReason.length) failures.push(`红线豁免未写理由 ${missingReason.length} 处`);

  for (const line of missingReason) console.error(`  · 缺理由：${line}`);
  console.log(`lint：error ${errors}｜warn ${warnings}（上限 ${max}）`);
  if (failures.length) {
    console.error(`lint 检查失败：\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log("lint 检查通过 ✓");
}

run();
