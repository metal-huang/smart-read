/**
 * 门禁 runner 层的纯判据（2026-10-06 对抗复审 P1-3：从 check.mjs / lint-count.mjs 提出，
 * 让判据有可 import 的测试资产——此前它们埋在自执行脚本里，改坏不红、假绿静默复发）。
 * check.mjs（快速通道/守卫触发）与 lint-count.mjs（基线/ESLint 定位）都从这里取判据；
 * 测试在 tests/unit/gateChecks.test.ts 与 tests/unit/batch2Gates.test.ts。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, resolve } from "node:path";

/**
 * G16 快速通道判据（2026-10-06 门禁假绿面 §一-1 改）：按**路径来源**，不按后缀——
 * 仅 `docs/` 目录与仓库根说明文件算纯文档改动；`tests/fixtures/*.md` 是测试前提，算代码改动。
 * 根说明文件放行 `README` 的语言变体（`README.zh-CN.md` 这类，2026-10-20 开源双语版落地时补）。
 * 2026-12-22：扩展名只认文档类（`.md` / `.markdown` / `.txt`）或无扩展名——原 `(?:\.[a-z]+)?`
 * 把 `README.ts` 也放进了快速通道，改一个同名源码文件就能跳过全量测试。
 */
export const ROOT_DOC_FILE =
  /^(?:(?:README(?:\.[a-z]{2}(?:-[A-Za-z]{2})?)?|AGENTS|CHANGELOG|LICENSE|CONTRIBUTING)\.(?:md|markdown|txt)|README|AGENTS|CHANGELOG|LICENSE|CONTRIBUTING)$/i;
export const isDocsOnlyChange = (files) =>
  files.length > 0 && files.every((f) => f.startsWith("docs/") || (!f.includes("/") && ROOT_DOC_FILE.test(f)));

/**
 * 契约文档判据（仅覆盖本身会命中 G16 文档快速通道的双语参考手册与 README）：
 * 改动这些文件时必须加跑 cli-mcp-parity，防止改漏参数表却靠快速通道静默放行。
 * （`skills/smart-read/SKILL.md` 不在 docs/ 或根说明文件下，默认已走完整档位。）
 */
export const isContractDoc = (file) =>
  file === "docs/reference.md" ||
  file === "docs/reference.zh-CN.md" ||
  file === "README.md" ||
  file === "docs/README.zh-CN.md";

/**
 * 基于同一份暂存路径快照决定本次检查档位计划（纯函数，避免 check.mjs 重复读暂存区且便于行为测试）：
 * - `"docs"`：命中 G16 纯文档快通道且未触及契约文档
 * - `"docs+parity"`：命中 G16 纯文档快通道且触及契约文档（需加跑 cli-mcp-parity）
 * - `"tier"`：走常规 fast / check / full 档位
 * @param {string[]} stagedFiles
 * @param {boolean} stagedMode
 * @returns {"docs" | "docs+parity" | "tier"}
 */
export function selectCheckPlanKind(stagedFiles, stagedMode) {
  if (!stagedMode || !isDocsOnlyChange(stagedFiles)) return "tier";
  return stagedFiles.some(isContractDoc) ? "docs+parity" : "docs";
}

/**
 * 重复率统一按两位小数归一化（dup-count 比对与 ratchet init/tighten 共用同一舍入算法，
 * 避免 toFixed 与 Math.round 尾差导致 tighten 后立即判红）。
 * @param {number} value
 * @returns {number}
 */
export function normalizeDupPercentage(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`重复率必须为有限数字，实际为 ${JSON.stringify(value)}`);
  }
  return Math.round(value * 100) / 100;
}

/** 列暂存路径的 git 参数单一来源：--no-renames 让重命名同时列旧名与新名，不能只拿新名判纯文档。 */
export const STAGED_NAME_ARGS = ["-c", "core.quotePath=false", "diff", "--cached", "--name-only", "--no-renames"];

const SRC_SPEC_FROM_BENCH = /["']\.\.\/src\/([^"']+)["']/g;
const REL_SPEC = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g;

const toSrcRel = (spec) => {
  const rel = spec.replace(/\.js$/, ".ts");
  return rel.endsWith(".ts") ? rel : `${rel}.ts`;
};

/**
 * 性能守卫触发名单反推（门禁假绿面 §一-2）：递归扫 bench 全树 .ts（复审 P2-3②）里
 * `../src/…`（含 `.js` 后缀形态）的静态 import/export 说明符得直接集合，再沿 src 内部
 * 相对 import 求传递闭包。本仓 tsconfig 无 paths 别名（2026-10-06 现查），说明符只有相对
 * 路径一种形态。说明符写错/目录形态 import 导致目标不存在时** stderr 响警**（复审 P2-3③），
 * 不再静默掉出名单。
 */
export function guardedSrcModules(root) {
  const seen = new Set();
  const queue = [];
  for (const f of readdirSync(join(root, "bench"), { recursive: true })) {
    if (!f.endsWith(".ts")) continue;
    for (const m of readFileSync(join(root, "bench", f), "utf8").matchAll(SRC_SPEC_FROM_BENCH)) {
      const rel = toSrcRel(m[1]);
      if (!seen.has(rel)) {
        seen.add(rel);
        queue.push(rel);
      }
    }
  }
  while (queue.length) {
    const rel = queue.pop();
    const abs = join(root, "src", rel);
    if (!existsSync(abs)) {
      console.error(`守卫名单反推：src/${rel} 不存在（说明符写错或目录形态 import？），已从名单略过——请人工核对`);
      continue;
    }
    const dir = posix.dirname(rel);
    for (const m of readFileSync(abs, "utf8").matchAll(REL_SPEC)) {
      const target = toSrcRel(posix.normalize(posix.join(dir, m[1])));
      if (!target.startsWith("../") && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

/**
 * 守卫触发判定：闭包内 src 模块 + `bench/`、`tools/`（度量台经 `../tools/csv.js` 读语料，
 * 复审 P2-3①）、`tests/unit/outlineRender`（呈现断言的钉板）。
 */
export const EXTRA_GUARD_TRIGGER = /^(?:bench\/|tools\/|tests\/unit\/outlineRender)/;
export const isGuardTrigger = (file, guardedSet) =>
  EXTRA_GUARD_TRIGGER.test(file) || (file.startsWith("src/") && guardedSet.has(file.slice("src/".length)));

/**
 * 棘轮基线「变松」判据（2026-10-09，台账 P1-12）：init 护栏与 baseline-integrity 守卫共用。
 * 返回 after 中高于 before 的数值维度名清单（空数组 = 未变松）；缺字段/非数字跳过——
 * 那一类由 baselineShapeErrors 硬报错兜住（2026-10-09 对抗审查补：此前声称「读取侧兜住」，
 * 实测 lint-count/dup-count 对字符串阈值静默放行，120 > "abc" 恒 false，前提为假）。
 */
export const loosenedDims = (before, after, dims) =>
  dims.filter((d) => typeof before[d] === "number" && typeof after[d] === "number" && after[d] > before[d]);

/**
 * 基线模式校验（2026-10-09，同日补）：dims 字段必须存在且为有限数字，返回坏字段名清单
 * （空数组 = 形态合法）。字符串阈值（含 "999" 这类数值形——JS 关系比较自动转型、等于静默抬上限）
 * 与删字段（undefined）同根因，一律硬报错，不许进比对。
 */
export const baselineShapeErrors = (base, dims) =>
  dims.filter((d) => typeof base?.[d] !== "number" || !Number.isFinite(base[d]));

/**
 * 测量环境是否变更：tool_version 或 scan_args 任一不同即视为「重建」而非「变松」——
 * 换工具大版本后基线数字与旧上限本就不比同一个东西（门禁设计 §4 共同纪律）。
 */
export const baselineEnvChanged = (before, after) =>
  before.tool_version !== after.tool_version || before.scan_args !== after.scan_args;

/**
 * init 护栏判定：entries 形如 { label, dims, before, after }，before 为既有基线（无则该文件跳过，
 * 冷启动不在护栏射程内）。返回 { loose, envChanged }；放行规则由调用方执行——
 * loose 为空直接放行，否则须 --force 且 envChanged（tool_version 确已变更）才放行。
 */
export function initVerdict(entries) {
  const loose = [];
  let envChanged = false;
  for (const { label, dims, before, after } of entries) {
    if (!before) continue;
    if (baselineEnvChanged(before, after)) envChanged = true;
    for (const d of loosenedDims(before, after, dims)) loose.push(`${label} ${d}：${before[d]} → ${after[d]}`);
  }
  return { loose, envChanged };
}

/**
 * 基线完整性守卫结果归类（2026-12-29 复审 P2-02）：守卫打印「跳过（非通过）」时外层不得改报通过。
 * @param {{ code: number, out: string, skipped?: boolean }} r
 * @returns {{ code: number, out: string, skipped?: boolean }}
 */
export const classifyBaselineResult = (r) =>
  r.code === 0 && r.out.includes("跳过（非通过）") ? { ...r, skipped: true } : r;

/**
 * 门禁外层汇总文案（2026-12-29 复审 P2-02）：跳过项不得被汇总句粉饰为「全部 N 项通过 ✓」。
 * 仅在零失败且零跳过时才打印「全部 N 项通过 ✓」；存在跳过时如实报通过数与跳过数。
 * @param {number} total
 * @param {number} failed
 * @param {number} skipped
 * @returns {string}
 */
export function formatCheckSummary(total, failed, skipped) {
  if (failed > 0) return `失败 ${failed}/${total} 项`;
  if (skipped > 0) return `通过 ${total - skipped}/${total} 项，跳过 ${skipped} 项（无失败）`;
  return `全部 ${total} 项通过 ✓`;
}

/**
 * 裁剪门禁子项输出：通过/跳过保持前 40 行，失败时保留头 10 行 + 尾 80 行，
 * 避免全量测试（70+ 文件）在 CI 失败时把末尾的 FAIL/断言详情截掉。
 * @param {string} out
 * @param {boolean} failed
 * @returns {string[]}
 */
export function formatGateOutput(out, failed) {
  const lines = out.split(/\r?\n/);
  if (!failed) return lines.slice(0, 40);
  if (lines.length <= 90) return lines;
  return [...lines.slice(0, 10), `...（省略中间 ${lines.length - 90} 行，完整失败摘要见下方）...`, ...lines.slice(-80)];
}

/**
 * 解析 `eslint -f json` 的 stdout：剥离 pnpm 11 在 package.json 变更后可能前置输出的非 JSON 行
 * （如 `Lockfile is up to date, resolution step is skipped`），只从首个以 `[` 开头的行起解析 JSON 数组。
 * 解析失败或结果不是数组时返回 null。
 */
export function parseEslintJsonReport(stdout) {
  if (typeof stdout !== "string") return null;
  let pos = 0;
  while (pos < stdout.length) {
    const lineEnd = stdout.indexOf("\n", pos);
    const slice = stdout.slice(pos).trimStart();
    if (slice.startsWith("[")) {
      try {
        const parsed = JSON.parse(slice);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // 前置日志行可能也以 `[` 开头（如 `[info]`），继续向后找真正的 JSON 数组起点
      }
    }
    if (lineEnd === -1) break;
    pos = lineEnd + 1;
  }
  return null;
}

/**
 * 定位本地已安装的 eslint JS 入口（通过 package.json 的 bin 字段解析），供门禁脚本直接用
 * `process.execPath` 执行，绕开 `pnpm exec` 在 stdout 注入锁文件提示并省去 Windows shell 包装。
 * 未安装或入口缺失时返回 null。
 */
export function resolveEslintBin(root) {
  try {
    const req = createRequire(join(root, "package.json"));
    const pkgPath = req.resolve("eslint/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.eslint;
    if (!rel) return null;
    const abs = resolve(dirname(pkgPath), rel);
    return existsSync(abs) ? abs : null;
  } catch {
    return null;
  }
}
