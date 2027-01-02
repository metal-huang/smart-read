/**
 * 基线完整性守卫（2026-10-09，台账 P1-12 第二层）：工作区棘轮基线不得松于对照提交里的版本。
 * ratchet.mjs 的 init 护栏只管得住"走 init 变松"，管不住手改基线 JSON——这一层在提交时把
 * 工作区基线与对照基线对账，补上后门剩下的那半。挂在 check 各档（含 G16 文档快速通道）：
 * lint-count/dup-count 读的是工作区基线文件，未提交的改松同样会让计数对账放水，所以本守卫
 * 比对的是工作区而非暂存区。
 *
 * 对照提交（2026-12-22）：
 * - 本地钩子不传可信基线，仍对 HEAD，拦住未提交的改松。
 * - CI 干净检出时工作区就是 HEAD，已提交的放宽会对 HEAD 假绿。此时必须另给可信基线：
 *   `--base=<sha>` 或环境变量 `SMART_READ_BASELINE_REF`（PR 用 base.sha，push 用 before）。
 *   工作区不得松于 HEAD，也不得松于该可信基线。
 * - 可信基线取不到（浅克隆、SHA 不在本地）⇒ 退出 1，不回退成只比 HEAD。
 * - 全零 SHA（新分支首次 push 的 before）只跳过可信基线比对，HEAD 与工作区检查仍要做；做完打印「跳过（非通过）」，不打印通过。
 * - 仓库尚无 HEAD 且没有可信基线 ⇒ 打印「跳过（非通过）」，不打印通过。
 *
 * 测量环境（tool_version/scan_args）变更 = 合法重建（换工具大版本），跳过数值比对——
 * 版本戳是否属实由 lint-count/dup-count 与实装工具的比对另守，伪造版本在那里硬报错。
 * 阈值字段形态先于比对硬校验（2026-10-09 对抗审查补）：字符串（含 "999" 数值形）或缺字段
 * 会直接判红——JS 关系比较对非数字静默不松口（120 > "abc" 恒 false），不校验等于留旁路。
 * 测试注入（同 fixture-hashes 的 --manifest 模式）：--head-lint=<路径>/--head-dup=<路径>
 * 用文件内容顶替 git show 的 HEAD 版本，--work-lint=/--work-dup= 顶替工作区版本，
 * --root=<目录> 改读另一份工作树（临时仓行为测试用）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { baselineEnvChanged, baselineShapeErrors, loosenedDims } from "./predicates.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));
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
const ROOT = argValue("--root=") ?? DEFAULT_ROOT;
const ZERO_SHA = /^0+$/;

/** 注入替身必须存在（硬报错，不静默跳过）；返回文件文本 */
function readInjected(p) {
  if (!existsSync(p)) {
    console.error(`基线完整性守卫：注入的替身 ${p} 不存在`);
    process.exit(1);
  }
  return readFileSync(p, "utf8");
}

function gitShow(ref, rel) {
  try {
    const listed = execFileSync("git", ["ls-tree", "--name-only", ref, "--", rel], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    if (!listed) return null;
    return execFileSync("git", ["show", `${ref}:${rel}`], { cwd: ROOT, encoding: "utf8" });
  } catch {
    console.error(`基线完整性守卫失败：读取 ${ref}:${rel} 失败，不能当成首次引入`);
    process.exit(1);
  }
}

function refExists(ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: ROOT, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/** 取工作区基线文本（或注入替身）；null = 工作区缺该文件 */
const workBaseline = (rel, override) =>
  override ? readInjected(override) : existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), "utf8") : null;

function compareSide(label, dims, refName, refText, work) {
  const failures = [];
  const notes = [];
  if (refText === null) {
    notes.push(`${label} 基线 ${refName} 尚无（首次引入），无比对对象`);
    return { failures, notes };
  }
  const ref = JSON.parse(refText);
  const badRef = baselineShapeErrors(ref, dims);
  if (badRef.length) failures.push(`${label} ${refName} 基线阈值字段缺失或非有限数字：${badRef.join("/")}`);
  if (badRef.length) return { failures, notes };
  if (baselineEnvChanged(ref, work)) {
    notes.push(`${label} 基线相对 ${refName} 的测量环境已变更（tool_version/scan_args），视为合法重建、跳过数值比对`);
    return { failures, notes };
  }
  for (const d of loosenedDims(ref, work, dims))
    failures.push(`${label} ${d}：${refName} ${ref[d]} → 工作区 ${work[d]}（变松）`);
  return { failures, notes };
}

function run() {
  const injected = Boolean(
    argValue("--head-lint=") || argValue("--work-lint=") || argValue("--head-dup=") || argValue("--work-dup="),
  );
  const trusted = (argValue("--base=") ?? process.env.SMART_READ_BASELINE_REF ?? "").trim();
  let headOk = true;
  if (!injected) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: ROOT, stdio: "pipe" });
    } catch {
      headOk = false;
    }
  }
  if (!headOk && !trusted) {
    console.log("基线完整性守卫：无 HEAD 提交可比对，跳过（非通过）");
    return;
  }
  if (trusted && ZERO_SHA.test(trusted)) {
    // 新分支首次 push 没有 before：只跳过可信侧，HEAD 与工作区检查继续。
    console.log(`基线完整性守卫：可信基线 ${trusted} 为全零（无前序提交），跳过可信基线比对（非通过）`);
  }
  if (trusted && !ZERO_SHA.test(trusted) && !refExists(trusted)) {
    console.error(
      `基线完整性守卫失败：可信基线 ${trusted} 不在本地（浅克隆或未取到 PR base / push before）。拒绝回退成只比 HEAD。`,
    );
    process.exit(1);
  }

  const failures = [];
  const notes = [];
  const trustedSkipped = Boolean(trusted && ZERO_SHA.test(trusted));
  const compareTrusted = Boolean(trusted && !trustedSkipped);
  for (const { rel, label, dims, headArg, workArg } of FILES) {
    const workText = workBaseline(rel, argValue(workArg));
    if (workText === null) {
      failures.push(`${label} 基线 ${rel} 在工作区缺失——基线必须提交（门禁设计 §4）`);
      continue;
    }
    const work = JSON.parse(workText);
    const badWork = baselineShapeErrors(work, dims);
    if (badWork.length) {
      failures.push(`${label} 工作区基线阈值字段缺失或非有限数字：${badWork.join("/")}`);
      continue;
    }
    if (headOk || argValue(headArg)) {
      const headText = argValue(headArg) ? readInjected(argValue(headArg)) : gitShow("HEAD", rel);
      const side = compareSide(label, dims, "HEAD", headText, work);
      failures.push(...side.failures);
      notes.push(...side.notes);
    }
    if (compareTrusted) {
      const baseText = gitShow(trusted, rel);
      const side = compareSide(label, dims, `可信基线 ${trusted}`, baseText, work);
      failures.push(...side.failures);
      notes.push(...side.notes);
    }
  }
  for (const n of notes) console.log(`  · ${n}`);
  if (failures.length) {
    console.error(
      `基线完整性守卫失败：工作区基线不得松于 HEAD` +
        (compareTrusted ? " 与可信基线" : "") +
        `、阈值字段必须是有限数字——\n  - ${failures.join("\n  - ")}` +
        `\n收紧请用 pnpm run ratchet:tighten；换工具大版本后的合法重建请 pnpm run ratchet:init -- --force。`,
    );
    process.exit(1);
  }
  if (trustedSkipped) {
    console.log("基线完整性守卫：可信基线跳过（非通过）");
    return;
  }
  console.log("基线完整性守卫通过 ✓");
}

run();
