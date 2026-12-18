/**
 * 基线完整性守卫（2026-10-09，台账 P1-12 第二层）：工作区棘轮基线不得松于 HEAD 里的版本。
 * ratchet.mjs 的 init 护栏只管得住"走 init 变松"，管不住手改基线 JSON——这一层在提交时把
 * 工作区基线与 HEAD 基线对账，补上后门剩下的那半。挂在 check 各档（含 G16 文档快速通道）：
 * lint-count/dup-count 读的是工作区基线文件，未提交的改松同样会让计数对账放水，所以本守卫
 * 比对的是工作区而非暂存区。
 * 测量环境（tool_version/scan_args）变更 = 合法重建（换工具大版本），跳过数值比对——
 * 版本戳是否属实由 lint-count/dup-count 与实装工具的比对另守，伪造版本在那里硬报错。
 * 阈值字段形态先于比对硬校验（2026-10-09 对抗审查补）：字符串（含 "999" 数值形）或缺字段
 * 会直接判红——JS 关系比较对非数字静默不松口（120 > "abc" 恒 false），不校验等于留旁路。
 * 测试注入（同 fixture-hashes 的 --manifest 模式）：--head-lint=<路径>/--head-dup=<路径>
 * 用文件内容顶替 git show 的 HEAD 版本，--work-lint=/--work-dup= 顶替工作区版本，
 * 供用例在不碰真仓库的前提下演出红绿两侧。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { baselineEnvChanged, baselineShapeErrors, loosenedDims } from "./predicates.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FILES = [
  {
    rel: "gate/lint_baseline.json",
    label: "lint",
    dims: ["max_warnings"],
    headArg: "--head-lint=",
    workArg: "--work-lint=",
  },
  {
    rel: "gate/dup_baseline.json",
    label: "重复代码",
    dims: ["clones", "lines", "percentage"],
    headArg: "--head-dup=",
    workArg: "--work-dup=",
  },
];

const argValue = (prefix) => process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);

/** 注入替身必须存在（硬报错，不静默跳过）；返回文件文本 */
function readInjected(p) {
  if (!existsSync(p)) {
    console.error(`基线完整性守卫：注入的替身 ${p} 不存在`);
    process.exit(1);
  }
  return readFileSync(p, "utf8");
}

/** 取 HEAD 里的基线文本；返回 null 表示 HEAD 尚无此基线（首次引入，无从谈"比 HEAD 松"） */
function headBaseline(rel, override) {
  if (override) return readInjected(override);
  try {
    return execFileSync("git", ["show", `HEAD:${rel}`], { cwd: ROOT, encoding: "utf8" });
  } catch {
    return null;
  }
}

/** 取工作区基线文本（或注入替身）；null = 工作区缺该文件 */
const workBaseline = (rel, override) =>
  override ? readInjected(override) : existsSync(`${ROOT}${rel}`) ? readFileSync(`${ROOT}${rel}`, "utf8") : null;

function run() {
  if (!argValue("--head-lint=") && !argValue("--work-lint=")) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: ROOT, stdio: "pipe" });
    } catch {
      // 无 HEAD（初始提交）时没有可对账的旧基线，比对无对象——明示跳过，不冒充通过
      console.log("基线完整性守卫：无 HEAD 提交可比对，跳过（非通过）");
      return;
    }
  }
  const failures = [];
  const notes = [];
  for (const { rel, label, dims, headArg, workArg } of FILES) {
    const workText = workBaseline(rel, argValue(workArg));
    if (workText === null) {
      failures.push(`${label} 基线 ${rel} 在工作区缺失——基线必须提交（门禁设计 §4）`);
      continue;
    }
    const headText = headBaseline(rel, argValue(headArg));
    if (headText === null) {
      notes.push(`${label} 基线 HEAD 尚无（首次引入），无比对对象`);
      continue;
    }
    const head = JSON.parse(headText);
    const work = JSON.parse(workText);
    /** 形态校验先于一切比对：两侧阈值字段必须是有限数字，否则比对本身已不可信 */
    const badHead = baselineShapeErrors(head, dims);
    const badWork = baselineShapeErrors(work, dims);
    if (badHead.length) failures.push(`${label} HEAD 基线阈值字段缺失或非有限数字：${badHead.join("/")}`);
    if (badWork.length) failures.push(`${label} 工作区基线阈值字段缺失或非有限数字：${badWork.join("/")}`);
    if (badHead.length || badWork.length) continue;
    if (baselineEnvChanged(head, work)) {
      notes.push(`${label} 基线测量环境已变更（tool_version/scan_args），视为合法重建、跳过数值比对`);
      continue;
    }
    for (const d of loosenedDims(head, work, dims))
      failures.push(`${label} ${d}：HEAD ${head[d]} → 工作区 ${work[d]}（变松）`);
  }
  for (const n of notes) console.log(`  · ${n}`);
  if (failures.length) {
    console.error(
      `基线完整性守卫失败：工作区基线不得松于 HEAD、阈值字段必须是有限数字——\n  - ${failures.join("\n  - ")}` +
        `\n收紧请用 pnpm run ratchet:tighten；换工具大版本后的合法重建请 pnpm run ratchet:init -- --force。`,
    );
    process.exit(1);
  }
  console.log("基线完整性守卫通过 ✓");
}

run();
