/**
 * Class 5（自动化统计替代手数）与 Class 6（CI 门禁一致性）测试。
 * CI 断言解析工作流步骤，并在同一有效步骤上验证执行性、非容错与可信基线绑定。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyBaselineResult, formatCheckSummary } from "../../gate/predicates.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

interface RepoStats {
  head: string;
  worktree: "clean" | "dirty";
  generated_at: string;
  dirs: Record<string, { files: number; lines: number }>;
  src_eslint_disables: Record<string, number>;
}

interface CiStep {
  name: string;
  uses: string;
  run: string;
  fetchDepth: string;
  nodeVersion: string;
  baselineRef: string;
  ifExpr: string;
  continueOnErrorExpr: string;
}

interface CiMatrixEntry {
  os: string;
  nodeVersion: string;
}

interface ParsedCi {
  verifyRunsOn: string;
  verifyIfExpr: string;
  verifyContinueOnErrorExpr: string;
  matrixInclude: CiMatrixEntry[];
  steps: CiStep[];
  jobs: string[];
}

interface CiParse {
  cur: CiStep | null;
  curMatrix: CiMatrixEntry | null;
  inVerify: boolean;
  inSteps: boolean;
  inMatrixInclude: boolean;
  runBlock: boolean;
  verifyRunsOn: string;
  verifyIfExpr: string;
  verifyContinueOnErrorExpr: string;
  matrixInclude: CiMatrixEntry[];
  jobs: string[];
}

/** 剥除 YAML 非引号标量的行尾注释（如 `false # temporarily disabled` → `false`） */
const stripYamlComment = (raw: string): string => raw.replace(/\s+#.*$/, "").trim();

/** 仅缺省或字面量 true 视为无条件执行（白名单：动态 if 与 false 均不放行） */
const isUnconditionalIf = (expr: string): boolean => expr === "" || expr === "true";

/** 仅缺省或字面量 false 视为阻断型（白名单：true 与动态表达式均不放行） */
const isBlockingContinue = (expr: string): boolean => expr === "" || expr === "false";

/** 只认 jobs.verify 与其 steps；其他 job、注释、条件 if 与 continue-on-error 均如实记录。 */
function parseCi(yml: string): ParsedCi {
  const steps: CiStep[] = [];
  const state: CiParse = {
    cur: null,
    curMatrix: null,
    inVerify: false,
    inSteps: false,
    inMatrixInclude: false,
    runBlock: false,
    verifyRunsOn: "",
    verifyIfExpr: "",
    verifyContinueOnErrorExpr: "",
    matrixInclude: [],
    jobs: [],
  };
  for (const line of yml.split(/\r?\n/)) {
    readCiLine(state, steps, line);
  }
  if (state.cur) steps.push(state.cur);
  if (state.curMatrix) state.matrixInclude.push(state.curMatrix);
  return {
    verifyRunsOn: state.verifyRunsOn,
    verifyIfExpr: state.verifyIfExpr,
    verifyContinueOnErrorExpr: state.verifyContinueOnErrorExpr,
    matrixInclude: state.matrixInclude,
    steps,
    jobs: state.jobs,
  };
}

function consumeRunBlock(state: CiParse, line: string): boolean {
  if (!state.runBlock || !state.cur) return false;
  if (line.trim() === "") return true;
  if (/^ {10,}\S/.test(line)) {
    state.cur.run = state.cur.run ? `${state.cur.run}\n${line.trim()}` : line.trim();
    return true;
  }
  state.runBlock = false;
  return false;
}

function readCiLine(state: CiParse, steps: CiStep[], line: string): void {
  if (leaveCiScope(state, steps, line) || !state.inSteps || consumeRunBlock(state, line)) return;
  const named = /^ {6}- name: (.+)$/.exec(line);
  if (!named) {
    if (state.cur) state.runBlock = applyCiField(state.cur, line);
    return;
  }
  if (state.cur) steps.push(state.cur);
  state.cur = {
    name: stripYamlComment(named[1]),
    uses: "",
    run: "",
    fetchDepth: "",
    nodeVersion: "",
    baselineRef: "",
    ifExpr: "",
    continueOnErrorExpr: "",
  };
}

/** 匹配可带单/双引号的 YAML 键（如 `if:` / `"if":` / `'if':`）及同行标量（空表示换行值） */
const keyValueAt = (indent: number, key: string, line: string): string | null => {
  const m = new RegExp(`^ {${indent}}(?:${key}|"${key}"|'${key}'):(.*)$`).exec(line);
  if (!m) return null;
  const val = stripYamlComment(m[1]);
  return val === "" ? "<multiline>" : val;
};

function flushStep(state: CiParse, steps: CiStep[]): void {
  if (state.cur) steps.push(state.cur);
  state.cur = null;
  state.runBlock = false;
}

function flushMatrix(state: CiParse): void {
  if (state.curMatrix) state.matrixInclude.push(state.curMatrix);
  state.curMatrix = null;
}

function readMatrixLine(state: CiParse, line: string): boolean {
  if (!state.inMatrixInclude) return false;
  const itemOs = /^ {10}- os:\s*(.+)$/.exec(line);
  if (itemOs) {
    flushMatrix(state);
    state.curMatrix = { os: stripYamlComment(itemOs[1]), nodeVersion: "" };
    return true;
  }
  const nodeVer = /^ {12}node-version:\s*(.+)$/.exec(line);
  if (nodeVer && state.curMatrix) {
    state.curMatrix.nodeVersion = stripYamlComment(nodeVer[1]);
    return true;
  }
  if (/^ {8}\S/.test(line) && !/^ {8}#/.test(line)) {
    flushMatrix(state);
    state.inMatrixInclude = false;
  }
  return false;
}

function applyVerifyJobField(state: CiParse, line: string): boolean {
  if (readMatrixLine(state, line)) return true;
  if (/^ {8}include:\s*(?:#.*)?$/.test(line)) {
    state.inMatrixInclude = true;
    return true;
  }
  const runsOn = keyValueAt(4, "runs-on", line);
  if (runsOn !== null) {
    state.verifyRunsOn = runsOn;
    return true;
  }
  const jobIf = keyValueAt(4, "if", line);
  if (jobIf !== null) {
    state.verifyIfExpr = jobIf;
    return true;
  }
  const jobCont = keyValueAt(4, "continue-on-error", line);
  if (jobCont !== null) {
    state.verifyContinueOnErrorExpr = jobCont;
    return true;
  }
  if (/^ {4}steps:\s*(?:#.*)?$/.test(line)) {
    state.inSteps = true;
    return true;
  }
  return false;
}

/** job 边界、verify 级 runs-on/if/continue-on-error/matrix（含 steps 之后）或 steps 入口。返回 true 表示本行已处理。 */
function leaveCiScope(state: CiParse, steps: CiStep[], line: string): boolean {
  const job = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
  if (job) {
    flushStep(state, steps);
    flushMatrix(state);
    state.jobs.push(job[1]);
    state.inVerify = job[1] === "verify";
    state.inSteps = false;
    state.inMatrixInclude = false;
    return true;
  }
  if (!state.inVerify) return false;
  if (/^ {4}[^#\s]/.test(line)) {
    flushStep(state, steps);
    flushMatrix(state);
    state.inSteps = false;
    state.inMatrixInclude = false;
  }
  return state.inSteps ? false : applyVerifyJobField(state, line);
}

/** 把一步里的 uses/run/if/continue-on-error/env 写进当前步骤；返回是否进入多行 run。 */
function applyCiField(cur: CiStep, line: string): boolean {
  const stepIf = keyValueAt(8, "if", line);
  if (stepIf !== null) cur.ifExpr = stepIf;
  const cont = keyValueAt(8, "continue-on-error", line);
  if (cont !== null) cur.continueOnErrorExpr = cont;
  const uses = /^ {8}uses:\s*(.+)$/.exec(line);
  if (uses) cur.uses = stripYamlComment(uses[1]);
  const depth = /^ {10}fetch-depth:\s*(.+)$/.exec(line);
  if (depth) cur.fetchDepth = stripYamlComment(depth[1]);
  const nodeVer = /^ {10}node-version:\s*(.+)$/.exec(line);
  if (nodeVer) cur.nodeVersion = stripYamlComment(nodeVer[1]);
  const base = /^ {10}SMART_READ_BASELINE_REF:\s*(.+)$/.exec(line);
  if (base) cur.baselineRef = stripYamlComment(base[1]);
  const run = /^ {8}run:\s*(.+)$/.exec(line);
  if (!run) return false;
  const value = stripYamlComment(run[1]);
  if (/^[|>][+-]?$/.test(value)) return true;
  cur.run = value;
  return false;
}

const EXPECTED_RUNS = [
  "pnpm install --frozen-lockfile",
  "pnpm run build",
  "pnpm run check:pack",
  "pnpm run bench:gen",
  "pnpm run check",
  "pnpm exec knip",
  "node gate/release.mjs --verify-pack",
];
const EXPECTED_BASELINE_REF = "${{ github.event.pull_request.base.sha || github.event.before }}";
const EXPECTED_MATRIX: CiMatrixEntry[] = [
  { os: "ubuntu-latest", nodeVersion: "22" },
  { os: "ubuntu-latest", nodeVersion: "24" },
  { os: "windows-latest", nodeVersion: "24" },
];

/** 统一校验 CI 门禁链路：矩阵、job 与关键步骤均须无条件执行、非容错，且同一 check 步骤绑定可信基线。 */
function assertValidCiWorkflow(yml: string): void {
  const { verifyRunsOn, verifyIfExpr, verifyContinueOnErrorExpr, matrixInclude, steps, jobs } = parseCi(yml);
  expect(verifyRunsOn).toBe("${{ matrix.os }}");
  expect(matrixInclude).toEqual(EXPECTED_MATRIX);
  // dependency-cruiser@18 要求 Node >=22，verify 矩阵不得包含会被其直接拒绝的 Node 20（Node 20 冒烟由独立 smoke-node20 job 承担）
  expect(matrixInclude.every((m) => m.nodeVersion !== "20")).toBe(true);
  expect(jobs).toContain("smoke-node20");
  expect(isUnconditionalIf(verifyIfExpr), `jobs.verify 不得带条件 if: ${verifyIfExpr}`).toBe(true);
  expect(isBlockingContinue(verifyContinueOnErrorExpr), `jobs.verify 不得容错: ${verifyContinueOnErrorExpr}`).toBe(
    true,
  );
  const active = steps.filter((s) => isUnconditionalIf(s.ifExpr));
  const checkout = active.find((s) => /^actions\/checkout@v\d+$/.test(s.uses));
  expect(checkout, "缺少无条件执行的 Checkout 步骤").toBeDefined();
  expect(isBlockingContinue(checkout!.continueOnErrorExpr)).toBe(true);
  expect(checkout!.fetchDepth).toBe("0");
  const setupNode = active.find((s) => /^actions\/setup-node@v\d+$/.test(s.uses));
  expect(setupNode, "缺少无条件执行的 Setup Node 步骤").toBeDefined();
  expect(setupNode!.nodeVersion).toBe("${{ matrix.node-version }}");
  const uploadDist = steps.find((s) => /^actions\/upload-artifact@v\d+$/.test(s.uses));
  expect(uploadDist?.ifExpr).toBe("matrix.os == 'ubuntu-latest' && matrix.node-version == 24");
  const runSteps = active.filter((s) => s.run.length > 0);
  expect(runSteps.map((s) => s.run)).toEqual(EXPECTED_RUNS);
  for (const step of runSteps) {
    expect(isBlockingContinue(step.continueOnErrorExpr), `关键步骤 "${step.name}" 不得容错`).toBe(true);
  }
  const checkStep = runSteps.find((s) => s.run === "pnpm run check");
  expect(checkStep?.baselineRef).toBe(EXPECTED_BASELINE_REF);
}

describe("gate/report-stats.mjs（机器产出精确规模统计，替代人工手数）", () => {
  it("输出合法 JSON，包含 HEAD、各目录精确计数且 no-regex-markdown 豁免为 0", { timeout: 20000 }, () => {
    const out = execFileSync(process.execPath, [join(ROOT, "gate/report-stats.mjs"), "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const stats = JSON.parse(out) as RepoStats;
    expect(stats.head).toMatch(/^[0-9a-f]{7,}$/);
    expect(stats.dirs.src.files).toBeGreaterThan(20);
    expect(stats.dirs.tests.files).toBeGreaterThan(20);
    expect(stats.src_eslint_disables["smart-read/no-regex-markdown"]).toBeUndefined();
  });
});

describe("CI 工作流与本地门禁命令一致（Class 6）", () => {
  const ciPath = join(ROOT, ".github/workflows/ci.yml");

  it("真实 ci.yml 通过完整步骤级、非容错与可信基线绑定校验", () => {
    expect(existsSync(ciPath), "缺少 .github/workflows/ci.yml").toBe(true);
    assertValidCiWorkflow(readFileSync(ciPath, "utf8"));
  });

  it("注释、其他 job 与简单多行 run 解析正确", () => {
    const fake = [
      "jobs:",
      "  verify:",
      "    steps:",
      "      - name: Checkout",
      "        uses: actions/checkout@v7",
      "        with:",
      "          fetch-depth: 0",
      "      # run: pnpm run check",
      "      - name: Run local gate suite",
      "        run: |",
      "          pnpm run check",
      "",
      "          echo extra",
      "  unused:",
      "    steps:",
      "      - name: Shadow",
      "        run: pnpm exec knip",
      "",
    ].join("\n");
    const { steps } = parseCi(fake);
    expect(steps.map((s) => s.run).filter(Boolean)).toEqual(["pnpm run check\necho extra"]);
  });

  it("负向防假绿：job/step 禁用、动态 if、容错与脱钩替代步骤全部判红（P2-01）", () => {
    const real = readFileSync(ciPath, "utf8").replace(/\r\n/g, "\n");
    const variants: Array<[string, string]> = [
      ["verify job 禁用", real.replace("  verify:\n", "  verify:\n    if: false\n")],
      ["verify job 动态 if", real.replace("  verify:\n", "  verify:\n    if: ${{ github.event_name == 'push' }}\n")],
      ["verify job continue-on-error", real.replace("  verify:\n", "  verify:\n    continue-on-error: true\n")],
      ["Checkout 禁用", real.replace("      - name: Checkout\n", "      - name: Checkout\n        if: false\n")],
      [
        "注释型 if: false",
        real.replace(
          "        run: pnpm run check\n",
          "        if: false # temporarily disabled\n        run: pnpm run check\n",
        ),
      ],
      [
        "check 步骤动态 if",
        real.replace(
          "        run: pnpm run check\n",
          "        if: ${{ github.event_name == 'push' }}\n        run: pnpm run check\n",
        ),
      ],
      [
        "check continue-on-error",
        real.replace("        run: pnpm run check\n", "        continue-on-error: true\n        run: pnpm run check\n"),
      ],
      [
        "check 表达式 continue-on-error",
        real.replace(
          "        run: pnpm run check\n",
          "        continue-on-error: ${{ true }}\n        run: pnpm run check\n",
        ),
      ],
      [
        "原 check 禁用并另起无可信基线替代步骤",
        real.replace(
          "        run: pnpm run check\n",
          "        if: false\n        run: pnpm run check\n      - name: Unchecked mirror\n        run: pnpm run check\n",
        ),
      ],
      [
        "多行 run 空行后追加命令",
        real.replace(
          "        run: pnpm run check\n",
          "        run: |\n          pnpm run check\n\n          echo tampered\n",
        ),
      ],
    ];
    for (const [label, mutated] of variants) {
      expect(mutated, `变体「${label}」替换未命中`).not.toBe(real);
      expect(() => assertValidCiWorkflow(mutated), `变体「${label}」未判红`).toThrow();
    }
  });
});

describe("CI 防假绿：YAML 合法写法变体（后置 job 字段、换行标量、引号键）", () => {
  const ciPath = join(ROOT, ".github/workflows/ci.yml");
  it("steps 后置容错/动态 if、换行条件与引号键全部判红", () => {
    const real = readFileSync(ciPath, "utf8").replace(/\r\n/g, "\n");
    const variants: Array<[string, string]> = [
      [
        "steps 后置 job 容错",
        real.replace("\n  smoke-node20:\n", "\n    continue-on-error: true\n\n  smoke-node20:\n"),
      ],
      [
        "steps 后置 job 动态 if",
        real.replace("\n  smoke-node20:\n", "\n    if: ${{ github.event_name == 'push' }}\n\n  smoke-node20:\n"),
      ],
      [
        "步骤动态 if 换行书写",
        real.replace(
          "        run: pnpm run check\n",
          "        if:\n          ${{ github.event_name == 'push' }}\n        run: pnpm run check\n",
        ),
      ],
      [
        "步骤容错 true 换行书写",
        real.replace(
          "        run: pnpm run check\n",
          "        continue-on-error:\n          true\n        run: pnpm run check\n",
        ),
      ],
      [
        "步骤引号键 if",
        real.replace("        run: pnpm run check\n", '        "if": false\n        run: pnpm run check\n'),
      ],
    ];
    for (const [label, mutated] of variants) {
      expect(mutated, `变体「${label}」替换未命中`).not.toBe(real);
      expect(() => assertValidCiWorkflow(mutated), `变体「${label}」未判红`).toThrow();
    }
  });
});

describe("gate/check.mjs 外层汇总口径（P2-02：跳过项不得报成全部通过）", () => {
  it("formatCheckSummary 区分全部通过、含跳过与有失败三态，且 check.mjs 接入该口径", () => {
    expect(formatCheckSummary(8, 0, 0)).toBe("全部 8 项通过 ✓");
    expect(formatCheckSummary(8, 0, 1)).toBe("通过 7/8 项，跳过 1 项（无失败）");
    expect(formatCheckSummary(8, 1, 1)).toBe("失败 1/8 项");
    const checkSrc = readFileSync(join(ROOT, "gate/check.mjs"), "utf8");
    expect(checkSrc).toContain("formatCheckSummary(plan.length, failed, skipped)");
    expect(checkSrc).toContain("classifyBaselineResult(");
  });

  it("真实基线守卫遇到全零 SHA 时归类为 skipped，汇总句不再输出「全部通过」", () => {
    const out = execFileSync(
      process.execPath,
      [join(ROOT, "gate/baseline-integrity.mjs"), "--base=0000000000000000000000000000000000000000"],
      { cwd: ROOT, encoding: "utf8" },
    );
    const classified = classifyBaselineResult({ code: 0, out });
    expect(classified.skipped).toBe(true);
    const summary = formatCheckSummary(8, 0, classified.skipped ? 1 : 0);
    expect(summary).toBe("通过 7/8 项，跳过 1 项（无失败）");
    expect(summary).not.toMatch(/全部 \d+ 项通过 ✓/);
  });
});
