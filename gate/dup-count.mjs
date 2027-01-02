/**
 * 重复代码计数对基线（G8 三维：块数／行数／重复率，扫描排除测试文件，--min-tokens 50）。
 * 三维须同时不超才放行，但**判定以块数为主**——重复率会被总行数增长稀释（新增重复块而文档涨得更快时
 * 重复率反而下降），单看它会漏判退化，故重复率只作参考维度并打印出来。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { baselineShapeErrors, normalizeDupPercentage } from "./predicates.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUT = join(ROOT, "gate", ".jscpd-out");
const BASELINE = join(ROOT, "gate", "dup_baseline.json");

/**
 * jscpd 5.x 的 JSON 报告实测结构：顶层只有 `duplicates` 与 `statistics`，
 * 三维取 `statistics.total.{clones, duplicatedLines, percentage}`。
 * 注意 `statistics.total.lines` 是**被扫描的总行数**（本仓 2695），不是重复行数——
 * 首跑时误取它当基线，写出了"0 个重复块却有 2695 重复行"这种自相矛盾的数。
 */
function readReport() {
  for (const dir of [OUT, join(OUT, "report")]) {
    if (!existsSync(dir)) continue;
    const file = readdirSync(dir).find((f) => f.endsWith(".json"));
    if (!file) continue;
    const total = JSON.parse(readFileSync(join(dir, file), "utf8")).statistics?.total;
    if (total) {
      return {
        clones: total.clones ?? 0,
        lines: total.duplicatedLines ?? 0,
        percentage: Number(total.percentage ?? 0),
        tool_version: `jscpd@${JSON.parse(readFileSync(join(ROOT, "node_modules/jscpd/package.json"), "utf8")).version}`,
      };
    }
  }
  throw new Error(`未在 ${OUT} 找到 jscpd 的统计（statistics.total）——请核对 jscpd 版本与 --output 结构`);
}

function measure() {
  if (!existsSync(join(ROOT, "node_modules/jscpd"))) {
    console.error("重复代码检查：未安装 jscpd（门禁批 3 的产物）。拒绝以「跳过」冒充通过。");
    process.exit(1);
  }
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  /**
   * --threshold 0 保持不动（报告要装下全部重复块，判定留给基线对账），但必须兜住非零退出
   * （2026-10-06，门禁假绿面 §二-7）：发现任何一处重复 jscpd 就以非零退出，而 JSON 报告照常
   * 落盘——此前 execFileSync 直接抛异常崩红，永远走不到三维上限比对，基线里的缓冲名义存在、
   * 实际够不着。与 lint-count 对 ESLint exit 1 的处置同构：非零退出但报告完整 ⇒ 正常对账路径。
   */
  try {
    execFileSync(
      "pnpm",
      [
        "exec",
        "jscpd",
        "src",
        "--reporters",
        "json",
        "--output",
        OUT,
        "--min-tokens",
        "50",
        "--threshold",
        "0",
        "--silent",
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        shell: process.platform === "win32", // pnpm 在 Windows 上是 .cmd，直调 ENOENT
      },
    );
  } catch (e) {
    try {
      return readReport(); // 报告落盘了：重复命中导致的非零退出，交三维对账说人话
    } catch {
      const detail = (typeof e.stderr === "string" && e.stderr.trim()) || e.message || "";
      console.error("重复代码检查：jscpd 进程本身失败（不是有重复，是没跑完/没出报告）——");
      console.error(`  退出码：${e.status ?? e.code ?? "未知"}`);
      if (detail) console.error(`  stderr：${detail.trim().split("\n").slice(0, 5).join("\n  ")}`);
      process.exit(1);
    }
  }
  return readReport();
}

function run() {
  if (process.argv.includes("--print")) {
    console.log(JSON.stringify(measure(), null, 2));
    return;
  }
  if (!existsSync(BASELINE)) {
    console.error("重复代码检查：缺基线文件 gate/dup_baseline.json。首跑请执行：node gate/ratchet.mjs init");
    process.exit(1);
  }
  const got = measure();
  const want = JSON.parse(readFileSync(BASELINE, "utf8"));
  /** 阈值形态硬校验（2026-10-09 对抗审查补）：字符串/缺字段会让下方 > 比对静默失真（0 > "很多" 恒 false） */
  const badShape = baselineShapeErrors(want, ["clones", "lines", "percentage"]);
  if (badShape.length) {
    console.error(
      `重复代码检查：基线阈值字段缺失或非有限数字（${badShape.join("/")}），拒绝比对——` +
        `基线可能被手改损坏，请人工核对后重建（pnpm run ratchet:init -- --force 须配合真实工具版本变更）。`,
    );
    process.exit(1);
  }
  /** 基线可比性校验（同 lint-count，门禁设计 §4；2026-10-06 补）：版本/扫描参数不符即硬报错要求重建 */
  const SCAN_ARGS = "src --min-tokens 50（排除测试）";
  if (got.tool_version !== want.tool_version || want.scan_args !== SCAN_ARGS) {
    console.error(
      `重复代码检查：基线测量环境已与当前不符，拒绝比对——` +
        `tool_version 基线 ${want.tool_version} / 当前 ${got.tool_version}；scan_args 基线 "${want.scan_args}" / 当前 "${SCAN_ARGS}"。` +
        `请执行 pnpm run ratchet:init 重建基线。`,
    );
    process.exit(1);
  }
  const over = [];
  if (got.clones > want.clones) over.push(`块数 ${got.clones} > 上限 ${want.clones}`);
  if (got.lines > want.lines) over.push(`行数 ${got.lines} > 上限 ${want.lines}`);
  // 与 ratchet init/tighten 共用同一两位小数归一化函数，消除舍入算法分歧
  const gotPercentage = normalizeDupPercentage(got.percentage);
  if (gotPercentage > want.percentage) over.push(`重复率 ${gotPercentage}% > 上限 ${want.percentage}%`);
  console.log(
    `重复代码：块 ${got.clones}（上限 ${want.clones}）｜行 ${got.lines}（${want.lines}）｜重复率 ${gotPercentage}%（${want.percentage}%）`,
  );
  if (over.length) {
    console.error(`重复代码检查失败：${over.join("；")}`);
    process.exit(1);
  }
  console.log("重复代码检查通过 ✓");
  rmSync(OUT, { recursive: true, force: true });
}

run();
