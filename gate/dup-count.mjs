/**
 * 重复代码计数对基线（G8 三维：块数／行数／重复率，扫描排除测试文件，--min-tokens 50）。
 * 三维须同时不超才放行，但**判定以块数为主**——重复率会被总行数增长稀释（新增重复块而文档涨得更快时
 * 重复率反而下降），单看它会漏判退化，故重复率只作参考维度并打印出来。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  execFileSync("npx", ["jscpd", "src", "--reporters", "json", "--output", OUT, "--min-tokens", "50", "--threshold", "0", "--silent"], {
    cwd: ROOT,
    encoding: "utf8",
    shell: process.platform === "win32", // npx 在 Windows 上是 .cmd，直调 ENOENT
  });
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
  const over = [];
  if (got.clones > want.clones) over.push(`块数 ${got.clones} > 上限 ${want.clones}`);
  if (got.lines > want.lines) over.push(`行数 ${got.lines} > 上限 ${want.lines}`);
  if (got.percentage > want.percentage) over.push(`重复率 ${got.percentage}% > 上限 ${want.percentage}%`);
  console.log(`重复代码：块 ${got.clones}（上限 ${want.clones}）｜行 ${got.lines}（${want.lines}）｜重复率 ${got.percentage}%（${want.percentage}%）`);
  if (over.length) {
    console.error(`重复代码检查失败：${over.join("；")}`);
    process.exit(1);
  }
  console.log("重复代码检查通过 ✓");
  rmSync(OUT, { recursive: true, force: true });
}

run();
