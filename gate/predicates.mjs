/**
 * 门禁 runner 层的纯判据（2026-10-06 对抗复审 P1-3：从 check.mjs / lint-count.mjs 提出，
 * 让判据有可 import 的测试资产——此前它们埋在自执行脚本里，改坏不红、假绿静默复发）。
 * check.mjs（快速通道/守卫触发）与 lint-count.mjs（豁免审计）都从这里取判据；
 * 测试在 tests/unit/gateChecks.test.ts。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, resolve } from "node:path";

/**
 * G16 快速通道判据（2026-10-06 门禁假绿面 §一-1 改）：按**路径来源**，不按后缀——
 * 仅 `docs/` 目录与仓库根说明文件算纯文档改动；`tests/fixtures/*.md` 是测试前提，算代码改动。
 * 根说明文件放行 `README` 的语言变体（`README.zh-CN.md` 这类，2026-10-20 开源双语版落地时补）。
 */
export const ROOT_DOC_FILE =
  /^(?:README(?:[.-][a-z]{2}(?:-[A-Za-z]{2})?)?|AGENTS|CHANGELOG|LICENSE|CONTRIBUTING)(?:\.[a-z]+)?$/i;
export const isDocsOnlyChange = (files) =>
  files.length > 0 && files.every((f) => f.startsWith("docs/") || (!f.includes("/") && ROOT_DOC_FILE.test(f)));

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
 * disable 注释合规判定（门禁假绿面 §一-3，G13/G30④）：任何 `eslint-disable` 都必须点名规则
 * 且带 `--` 理由。返回 null（合规或该行不含 disable）或违规原因字符串。
 * 扫描面 = src + tests + bench（2026-10-06 复审 P2-2：no-bare-runtime 红线的生效面在 tests/bench，
 * 只扫 src 会让那里的 blanket disable 关掉红线而审计看不见）。
 */
export function classifyDisableLine(line) {
  const m = line.match(/eslint-disable(?:-next-line|-line)?\b([^\n]*)/);
  if (!m) return null;
  const rest = (m[1] ?? "").replace(/\*\/\s*$/, ""); // 剥块注释收尾的星号斜杠
  const rulesPart = rest.split("--")[0].trim();
  if (!rulesPart) return "未点名规则的 blanket disable";
  if (!/--\s*\S/.test(rest)) return "豁免未写理由";
  return null;
}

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
