/**
 * 门禁判据层与 runner 的测试资产（2026-10-06 对抗复审 P1-3）：判据此前埋在自执行脚本里，
 * 改坏不红、假绿静默复发。纯函数直测 gate/predicates.mjs；runner 层（fixture-hashes /
 * deps-allowlist）走子进程 + argv 注入（--manifest / 目标 package.json 路径）。
 * 注意：本文件自身也在豁免审计扫描面内，探针字符串一律拼接书写，不得出现连续的禁用指令字样。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  baselineEnvChanged,
  baselineShapeErrors,
  formatGateOutput,
  guardedSrcModules,
  initVerdict,
  isDocsOnlyChange,
  isGuardTrigger,
  loosenedDims,
  parseEslintJsonReport,
  resolveEslintBin,
  STAGED_NAME_ARGS,
} from "../../gate/predicates.mjs";
import { auditDisableCommentsInSource } from "../../gate/disable-audit.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** 探针拼写：审计逐行扫本文件，连续写出指令字样会把自己判成违规 */
const DISABLE = "eslint" + "-disable";

/** 直调 node 跑门禁脚本（Windows 上 process.execPath 直调无 shell 问题），返回退出码与合并输出 */
const runGate = (script: string, args: string[] = []) => {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, script), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
};

const tmpFile = (name: string, content: string) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-checks-"));
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};

describe("isDocsOnlyChange（G16 快速通道判据，按路径来源不按后缀）", () => {
  it("docs/ 目录与仓库根说明文件算纯文档", () => {
    expect(isDocsOnlyChange(["docs/prd/x.md"])).toBe(true);
    expect(isDocsOnlyChange(["docs/a.md", "docs/b.md"])).toBe(true);
    expect(isDocsOnlyChange(["README.md"])).toBe(true);
    expect(isDocsOnlyChange(["README.zh-CN.md"])).toBe(true);
    expect(isDocsOnlyChange(["AGENTS.md", "docs/a.md"])).toBe(true);
  });
  it("tests/fixtures 的 .md 是测试前提，算代码改动", () => {
    expect(isDocsOnlyChange(["tests/fixtures/x.md"])).toBe(false);
    expect(isDocsOnlyChange(["docs/a.md", "src/x.ts"])).toBe(false);
  });
  it("大小写与伪后缀不混进快速通道", () => {
    expect(isDocsOnlyChange(["DOCS/x.md"])).toBe(false);
    expect(isDocsOnlyChange(["README.tar.gz"])).toBe(false);
    expect(isDocsOnlyChange(["README.ts"])).toBe(false);
    expect(isDocsOnlyChange(["AGENTS.mjs"])).toBe(false);
    expect(isDocsOnlyChange(["CHANGELOG.js"])).toBe(false);
    expect(isDocsOnlyChange(["README.txt"])).toBe(true);
    expect(isDocsOnlyChange(["LICENSE"])).toBe(true);
  });
  it("空清单不算纯文档（保守走全量）", () => {
    expect(isDocsOnlyChange([])).toBe(false);
  });
});

describe("G16 快速通道：git 重命名实测（不能只看 rename 后的新名字）", { timeout: 45_000 }, () => {
  const TMP_PARENT = fileURLToPath(new URL("../.tmp/", import.meta.url));
  mkdirSync(TMP_PARENT, { recursive: true });
  const TMP = mkdtempSync(join(TMP_PARENT, "gate-g16-rename-"));
  /** pre-commit 钩子会导出 GIT_DIR 等变量；不剥掉就会把 git 命令打回真实 worktree 仓（2026-12-22 实伤） */
  const gitEnv = () =>
    Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")));
  const gitIn = (dir: string, args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: gitEnv() });
  const renameRepo = (from: string, to: string): string => {
    mkdirSync(TMP, { recursive: true });
    const dir = mkdtempSync(join(TMP, "case-"));
    gitIn(dir, ["init", "-q"]);
    gitIn(dir, ["config", "user.email", "gate@test.invalid"]);
    gitIn(dir, ["config", "user.name", "gate-test"]);
    mkdirSync(dirname(join(dir, from)), { recursive: true });
    writeFileSync(join(dir, from), "export const answer = 42;\n");
    gitIn(dir, ["add", from]);
    gitIn(dir, ["commit", "-q", "-m", "init"]);
    mkdirSync(dirname(join(dir, to)), { recursive: true });
    gitIn(dir, ["mv", from, to]);
    return dir;
  };
  const names = (dir: string, args: string[]) => gitIn(dir, args).split(/\r?\n/).filter(Boolean);
  const withRenameRepo = (from: string, to: string, check: (dir: string) => void): void => {
    const dir = renameRepo(from, to);
    try {
      check(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  afterAll(() => rmSync(TMP, { recursive: true, force: true }));

  it("src/x.ts 改名为 docs/x.md：默认只列新名（旧判据假绿），--no-renames 列全两边 ⇒ 不算纯文档", () =>
    withRenameRepo("src/x.ts", "docs/x.md", (dir) => {
      const plain = names(dir, ["diff", "--cached", "--name-only"]);
      expect(plain).toEqual(["docs/x.md"]);
      expect(isDocsOnlyChange(plain)).toBe(true); // 旧参数下的假绿现场
      const full = names(dir, STAGED_NAME_ARGS);
      expect(full).toEqual(expect.arrayContaining(["src/x.ts", "docs/x.md"]));
      expect(isDocsOnlyChange(full)).toBe(false);
    }));
  it("README.md 改名为 README.ts：新名是源码扩展名，--no-renames 后一样不算纯文档", () =>
    withRenameRepo("README.md", "README.ts", (dir) => {
      expect(isDocsOnlyChange(names(dir, STAGED_NAME_ARGS))).toBe(false);
    }));
  it("相邻合法样本：docs 内文档改名仍走快速通道", () =>
    withRenameRepo("docs/a.md", "docs/b.md", (dir) => {
      expect(isDocsOnlyChange(names(dir, STAGED_NAME_ARGS))).toBe(true);
    }));
});

describe("guardedSrcModules（性能守卫触发名单反推）", () => {
  const set = guardedSrcModules(ROOT);
  it("覆盖度量台直接触及与其传递闭包", () => {
    for (const rel of [
      "config.ts",
      "types.ts",
      "pipeline/sectionReader.ts",
      "router.ts",
      "pipeline/structureParser.ts",
      "search/bm25.ts",
      "session/parseCache.ts",
    ]) {
      expect(set.has(rel), `应覆盖 src/${rel}`).toBe(true);
    }
  });
  it("未被度量台触及的模块不在名单", () => {
    for (const rel of ["index.ts", "server.ts"]) {
      expect(set.has(rel), `不应覆盖 src/${rel}`).toBe(false);
    }
  });
});

describe("isGuardTrigger（确定性检查项触发判定）", () => {
  const set = guardedSrcModules(ROOT);
  it("闭包内 src 模块触发，闭包外不触发", () => {
    expect(isGuardTrigger("src/pipeline/sectionReader.ts", set)).toBe(true);
    expect(isGuardTrigger("src/index.ts", set)).toBe(false);
  });
  it("bench/ 与 tools/ 直接触发（P2-3①：度量台经 tools/csv 读语料）", () => {
    expect(isGuardTrigger("bench/measure-perf.ts", set)).toBe(true);
    expect(isGuardTrigger("tools/csv.ts", set)).toBe(true);
  });
  it("docs 不触发", () => {
    expect(isGuardTrigger("docs/prd/x.md", set)).toBe(false);
  });
});

describe("auditDisableCommentsInSource（豁免审计：须点名规则 + 带理由）", () => {
  it("不含指令的普通代码与普通注释放行", () => {
    expect(auditDisableCommentsInSource("const x = 1;")).toEqual([]);
    expect(auditDisableCommentsInSource("/* 普通注释 */\nconst x = 1;")).toEqual([]);
  });
  it("blanket 禁用（不点名规则）违规", () => {
    expect(auditDisableCommentsInSource(`/* ${DISABLE} */\nconst x = 1;`)[0]?.reason).toContain("blanket");
    expect(auditDisableCommentsInSource(`// ${DISABLE}-next-line\nconst x = 1;`)[0]?.reason).toContain("blanket");
  });
  it("点名规则但无理由违规", () => {
    expect(
      auditDisableCommentsInSource(`// ${DISABLE}-next-line smart-read/no-exec\nconst x = 1;`)[0]?.reason,
    ).toContain("理由");
    expect(auditDisableCommentsInSource(`/* ${DISABLE} smart-read/no-exec */\nconst x = 1;`)[0]?.reason).toContain(
      "理由",
    );
  });
  it("点名规则且带 -- 理由放行", () => {
    expect(
      auditDisableCommentsInSource(`// ${DISABLE}-next-line smart-read/no-exec -- 探针用例\nconst x = 1;`),
    ).toEqual([]);
    expect(auditDisableCommentsInSource(`/* ${DISABLE} smart-read/no-exec -- 规则自身测试 */\nconst x = 1;`)).toEqual(
      [],
    );
  });
});

describe("fixture-hashes 子进程（fixture 内容变了清单没同笔更新 ⇒ 硬拦）", () => {
  it("仓内清单与 fixture 一致时通过", { timeout: 45_000 }, () => {
    const r = runGate("gate/fixture-hashes.mjs");
    expect(r.code, r.out).toBe(0);
  });
  it("注入错哈希清单（files 空表）⇒ 全数未登记，退出 1", { timeout: 45_000 }, () => {
    const bad = tmpFile("bad-hashes.json", JSON.stringify({ algorithm: "sha256", files: {} }));
    const r = runGate("gate/fixture-hashes.mjs", [`--manifest=${bad}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("未登记");
  });
  it("清单路径不存在 ⇒ 硬报错退出 1（不静默跳过）", { timeout: 45_000 }, () => {
    const r = runGate("gate/fixture-hashes.mjs", ["--manifest=" + join(tmpdir(), "no-such-manifest.json")]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("缺清单");
  });
});

describe("doc-links 子进程（2026-10-07；2026-10-10 改判：不写链接，也不点名条目）", () => {
  it("仓内受控 .md 无此类链接 ⇒ 通过", { timeout: 45_000 }, () => {
    const r = runGate("gate/doc-links.mjs");
    expect(r.code, r.out).toBe(0);
  });
  it("带 ](…backlog/…) 链接 ⇒ 退出 1，消息点名规则出处与新约定", { timeout: 45_000 }, () => {
    const dead = tmpFile("dead-link.md", "背景见[复审报告](docs/backlog/some-entry.md)一节。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("AGENTS.md §3");
    expect(r.out).toContain("条目名引用");
  });
  it(
    "reference-style 定义行 [x]: ../backlog/y.md ⇒ 退出 1（2026-10-09 台账 P2尾巴①，亲测曾逃逸）",
    { timeout: 45_000 },
    () => {
      const dead = tmpFile("dead-ref.md", "背景见[复审报告]一节。\n\n[复审报告]: ../backlog/some-entry.md\n");
      const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("AGENTS.md §3");
    },
  );
  it("URL 编码形 backlog%2F ⇒ 退出 1（先归一化再判）", { timeout: 45_000 }, () => {
    const dead = tmpFile("dead-encoded.md", "背景见[复审报告](docs/backlog%2Fsome-entry.md)一节。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("AGENTS.md §3");
  });
  it(
    "编码链接 + 同行杂散 % ⇒ 退出 1（2026-10-09 CR P1：整行解码被非法 % 炸掉、连累本行链接放行）",
    { timeout: 45_000 },
    () => {
      const dead = tmpFile("dead-stray-pct.md", "完成度 100% 见 [复审报告](docs/backlog%2Fsome-entry.md)。\n");
      const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("AGENTS.md §3");
    },
  );
  it("条目名引用（无 markdown 链接）⇒ 退出 1（2026-10-10 改判：点名不依赖链接语法）", { timeout: 45_000 }, () => {
    const dead = tmpFile("mention-full.md", "见本地工程台账『复审报告』。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("mention-full.md:1");
  });
  it("孤立「台账」+ 条目名引号（『「与弯直双引号）各形态 ⇒ 退出 1", { timeout: 45_000 }, () => {
    const dead = tmpFile(
      "mention-quotes.md",
      '见台账『甲』。\n见台账「乙」。\n对应台账“丙”条目。\n工程台账"丁"条目。\n',
    );
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("mention-quotes.md:1");
    expect(r.out).toContain("mention-quotes.md:4");
  });
  it("`_BACKLOG_` 条目文件名样式 ⇒ 退出 1", { timeout: 45_000 }, () => {
    const dead = tmpFile("mention-filename.md", "细节见 20261004_BACKLOG_开源上线清单.md。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
  });
  it("裸「台账」泛指散文（不带条目名引号）⇒ 放行", { timeout: 45_000 }, () => {
    const ok = tmpFile("ok-prose.md", "台账 §二-4 注已结清。\n见台账各条注记。\n（工程台账另有记录）\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${ok}`]);
    expect(r.code, r.out).toBe(0);
  });
  it(
    "跨行行内链接：`](` 换行接 backlog 目的地 ⇒ 退出 1，坐标报 opener 行（2026-10-09 CR P2-1）",
    { timeout: 45_000 },
    () => {
      const dead = tmpFile("dead-cross-inline.md", "背景见[复审报告](\ndocs/backlog/some-entry.md)一节。\n");
      const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("dead-cross-inline.md:1"); // 报的是 `[](` 所在行，不是目的地行
    },
  );
  it("跨行 reference 定义：`[x]:` 换行接 backlog 目的地 ⇒ 退出 1", { timeout: 45_000 }, () => {
    const dead = tmpFile("dead-cross-ref.md", "背景见[复审报告]一节。\n\n[复审报告]:\ndocs/backlog/some-entry.md\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("dead-cross-ref.md:3");
  });
  it("三行形态：`](` 换行、目的地、再换行 `)` 也抓（目的地与 `)` 之间同样允许一个换行）", { timeout: 45_000 }, () => {
    const dead = tmpFile("dead-cross-3line.md", "见[复审报告](\ndocs/backlog/some-entry.md\n)一节。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${dead}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("dead-cross-3line.md:1");
  });
  it("跨行且指向真实存在目标（与 backlog 无关）⇒ 放行（拼接复判不误伤普通换行链接）", { timeout: 45_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-links-ok-"));
    writeFileSync(join(dir, "target.md"), "# ok\n");
    const ok = join(dir, "ok-cross.md");
    writeFileSync(ok, "见[设计文档](\n./target.md)一节。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${ok}`]);
    expect(r.code, r.out).toBe(0);
  });
});

describe("doc-links 本地相对断链守卫（主仓 .md 相对链接目标必须存在）", () => {
  it("负向证明：主仓本地相对链接目标不存在 ⇒ 退出 1 并报断链位置", { timeout: 45_000 }, () => {
    const broken = tmpFile("broken-local.md", "见[缺失文档](../design/no-such-file.md)一节。\n");
    const r = runGate("gate/doc-links.mjs", [`--files=${broken}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("本地相对断链");
    expect(r.out).toContain("broken-local.md:1 -> ../design/no-such-file.md");
  });
  it("围栏代码块内的普通相对链接示例放行（但 backlog 引用仍不豁免）", { timeout: 45_000 }, () => {
    const okFence = tmpFile("fence-example.md", "```md\n[示例](../design/example-only.md)\n```\n");
    const rOk = runGate("gate/doc-links.mjs", [`--files=${okFence}`]);
    expect(rOk.code, rOk.out).toBe(0);

    const badFence = tmpFile("fence-backlog.md", "```md\n[草稿](../backlog/secret.md)\n```\n");
    const rBad = runGate("gate/doc-links.mjs", [`--files=${badFence}`]);
    expect(rBad.code).toBe(1);
    expect(rBad.out).toContain("fence-backlog.md:2");
  });
  it("尖括号含空格断链必拦，带平衡括号的真实路径放行", { timeout: 45_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-links-cm-"));
    writeFileSync(join(dir, "foo(1).md"), "# ok\n");
    const okParens = join(dir, "ok-parens.md");
    writeFileSync(okParens, "见[带括号文档](./foo(1).md)。\n");
    const rOk = runGate("gate/doc-links.mjs", [`--files=${okParens}`]);
    expect(rOk.code, rOk.out).toBe(0);

    const badAngle = join(dir, "bad-angle.md");
    writeFileSync(badAngle, "见[空格缺失](<./missing file.md>)。\n");
    const rBad = runGate("gate/doc-links.mjs", [`--files=${badAngle}`]);
    expect(rBad.code).toBe(1);
    expect(rBad.out).toContain("bad-angle.md:1");
  });
});

describe("棘轮变松判据（2026-10-09 台账 P1-12：init 护栏与基线完整性守卫共用）", () => {
  const env = { tool_version: "v10.0.0", scan_args: "eslint ." };
  it("loosenedDims：任一数维上涨即列出，收紧与持平不算", () => {
    expect(loosenedDims({ max_warnings: 10 }, { max_warnings: 11 }, ["max_warnings"])).toEqual(["max_warnings"]);
    expect(loosenedDims({ max_warnings: 10 }, { max_warnings: 10 }, ["max_warnings"])).toEqual([]);
    expect(loosenedDims({ max_warnings: 10 }, { max_warnings: 9 }, ["max_warnings"])).toEqual([]);
    expect(
      loosenedDims({ clones: 0, lines: 0, percentage: 0 }, { clones: 0, lines: 0, percentage: 0.5 }, [
        "clones",
        "lines",
        "percentage",
      ]),
    ).toEqual(["percentage"]);
  });
  it("loosenedDims：缺字段或非数字跳过（那一类由 baselineShapeErrors 硬报错兜住）", () => {
    expect(loosenedDims({}, { max_warnings: 99 }, ["max_warnings"])).toEqual([]);
    expect(loosenedDims({ max_warnings: "big" }, { max_warnings: 99 }, ["max_warnings"])).toEqual([]);
  });
  it("baselineShapeErrors：字符串（含数值形）、缺字段、非有限数全部报坏，合法数值放行", () => {
    expect(baselineShapeErrors({ max_warnings: "abc" }, ["max_warnings"])).toEqual(["max_warnings"]);
    expect(baselineShapeErrors({ max_warnings: "999" }, ["max_warnings"])).toEqual(["max_warnings"]); // 数值形字符串
    expect(baselineShapeErrors({}, ["max_warnings"])).toEqual(["max_warnings"]); // 删字段
    expect(
      baselineShapeErrors({ clones: NaN, lines: Infinity, percentage: 0 }, ["clones", "lines", "percentage"]),
    ).toEqual(["clones", "lines"]);
    expect(baselineShapeErrors({ clones: 0, lines: 0, percentage: 0.5 }, ["clones", "lines", "percentage"])).toEqual(
      [],
    );
  });
  it("baselineEnvChanged：tool_version 或 scan_args 任一变更即算重建", () => {
    expect(baselineEnvChanged(env, { ...env })).toBe(false);
    expect(baselineEnvChanged(env, { ...env, tool_version: "v11.0.0" })).toBe(true);
    expect(baselineEnvChanged(env, { ...env, scan_args: "eslint src" })).toBe(true);
  });
  it("initVerdict：冷启动（无既有基线）不报变松", () => {
    const v = initVerdict([
      { label: "lint", dims: ["max_warnings"], before: null, after: { max_warnings: 999, ...env } },
    ]);
    expect(v.loose).toEqual([]);
    expect(v.envChanged).toBe(false);
  });
  it("initVerdict：变松且环境未变更 ⇒ 必须被拦（loose 非空、envChanged false）", () => {
    const v = initVerdict([
      {
        label: "lint",
        dims: ["max_warnings"],
        before: { max_warnings: 100, ...env },
        after: { max_warnings: 110, ...env },
      },
      { label: "重复代码", dims: ["clones"], before: { clones: 0, ...env }, after: { clones: 0, ...env } },
    ]);
    expect(v.loose).toEqual(["lint max_warnings：100 → 110"]);
    expect(v.envChanged).toBe(false);
  });
  it("initVerdict：变松但 tool_version 确已变更 ⇒ envChanged true，留给 --force 放行", () => {
    const v = initVerdict([
      {
        label: "lint",
        dims: ["max_warnings"],
        before: { max_warnings: 100, ...env },
        after: { max_warnings: 110, tool_version: "v11.0.0", scan_args: "eslint ." },
      },
    ]);
    expect(v.loose).toHaveLength(1);
    expect(v.envChanged).toBe(true);
  });
});

describe("baseline-integrity 子进程（工作区基线不得松于 HEAD）", () => {
  const realLint = () =>
    JSON.parse(readFileSync(join(ROOT, "gate/lint_baseline.json"), "utf8")) as Record<string, unknown>;
  it("仓内工作区基线与 HEAD 一致 ⇒ 通过", { timeout: 45_000 }, () => {
    const r = runGate("gate/baseline-integrity.mjs");
    expect(r.code, r.out).toBe(0);
  });
  it("注入更紧的 HEAD 基线（模拟工作区被改松）⇒ 退出 1 且点名变松维度", { timeout: 45_000 }, () => {
    const tighter = tmpFile("head-lint.json", JSON.stringify({ ...realLint(), max_warnings: 0 }));
    const r = runGate("gate/baseline-integrity.mjs", [`--head-lint=${tighter}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("max_warnings");
    expect(r.out).toContain("变松");
  });
  it("HEAD 基线测量环境已变更 ⇒ 视为合法重建跳过数值比对，不误红", { timeout: 45_000 }, () => {
    const rebuilt = tmpFile(
      "head-lint-rebuilt.json",
      JSON.stringify({ ...realLint(), max_warnings: 0, tool_version: "v0.0.0-老版本" }),
    );
    const r = runGate("gate/baseline-integrity.mjs", [`--head-lint=${rebuilt}`]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("合法重建");
  });
  it("字符串阈值必红（2026-10-09 对抗审查）：工作区侧注入 'abc' 与数值形 '999' 都退出 1", { timeout: 45_000 }, () => {
    for (const v of ["abc", "999"]) {
      const bad = tmpFile(`work-lint-${v}.json`, JSON.stringify({ ...realLint(), max_warnings: v }));
      const r = runGate("gate/baseline-integrity.mjs", [`--work-lint=${bad}`]);
      expect(r.code, `max_warnings=${JSON.stringify(v)} 应判红`).toBe(1);
      expect(r.out).toContain("非有限数字");
    }
  });
  it("HEAD 侧基线损坏（阈值缺字段）也判红——比对本身已不可信，不静默跳过", { timeout: 45_000 }, () => {
    const broken = tmpFile(
      "head-lint-broken.json",
      JSON.stringify({ tool_version: "v10.11.0", scan_args: "eslint ." }),
    );
    const r = runGate("gate/baseline-integrity.mjs", [`--head-lint=${broken}`]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("HEAD 基线阈值字段");
  });
});

describe("knip 转严钉死（2026-10-07 台账 P2 #12：谁把 advisory 加回去谁红）", () => {
  const src = readFileSync(join(ROOT, "gate/check.mjs"), "utf8");
  it("KNIP 定义不带 advisory，且在 full 档名单里", () => {
    const def = src.split("\n").find((l) => l.includes("const KNIP"));
    expect(def, "gate/check.mjs 里应找到 KNIP 定义").toBeDefined();
    expect(def).not.toContain("advisory");
    expect(src).toMatch(/full:\s*\[[^\]]*\bKNIP\b/);
  });
});

describe("deps-allowlist 子进程（R3 运行时依赖白名单）", () => {
  const LEGAL = {
    "@modelcontextprotocol/sdk": "^1",
    "remark-frontmatter": "^5",
    "remark-parse": "^11",
    unified: "^11",
    zod: "^3",
  };
  it("五个合法依赖 ⇒ 通过", { timeout: 45_000 }, () => {
    const r = runGate("gate/deps-allowlist.mjs", [tmpFile("package.json", JSON.stringify({ dependencies: LEGAL }))]);
    expect(r.code, r.out).toBe(0);
  });
  it("名单外依赖 ⇒ 退出 1", { timeout: 45_000 }, () => {
    const r = runGate("gate/deps-allowlist.mjs", [
      tmpFile("package.json", JSON.stringify({ dependencies: { ...LEGAL, lodash: "^4" } })),
    ]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("lodash");
  });
  it(
    "名单内依赖部分声明 ⇒ 通过（bundle 时代两态语义：在册未声明已打进产物属合法，2026-10-12 裁定）",
    { timeout: 45_000 },
    () => {
      const incomplete = Object.fromEntries(Object.entries(LEGAL).filter(([name]) => name !== "zod"));
      const r = runGate("gate/deps-allowlist.mjs", [
        tmpFile("package.json", JSON.stringify({ dependencies: incomplete })),
      ]);
      expect(r.code, r.out).toBe(0);
    },
  );
  it("dependencies 空对象 ⇒ 通过（bundle 时代常态：依赖全部打进产物挂 devDependencies）", { timeout: 45_000 }, () => {
    const r = runGate("gate/deps-allowlist.mjs", [tmpFile("package.json", JSON.stringify({ dependencies: {} }))]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("bundle 时代常态为空");
  });
});

/**
 * 2026-11-28 不变量：check:full 必须是 check 档的超集。
 * 背景：批 4 加 DEPS（依赖方向守卫）时只挂进 check 档，full 档漏了——AGENTS §4 明写 full 是
 * 「check 再加构建/knip/完整性能守卫」，即 full ⊇ check。此测试解析 gate/check.mjs 的 TIERS 定义，
 * 钉死「check 里出现的每个检查项常量名，full 里必须也有」，防止再漏。
 */
describe("TIERS 三档不变量：full ⊇ check ⊇ fast（防新增检查项只挂一档）", () => {
  const src = readFileSync(join(ROOT, "gate/check.mjs"), "utf8");
  /** 从 TIERS 对象里取某档的展开项名（如 full: [...CORE, FORMAT, ..., DEPS, BUILD] → Set） */
  const tierItems = (name: string): Set<string> => {
    const m = src.match(new RegExp(`\\b${name}:\\s*\\[([^\\]]+)\\]`));
    expect(m, `未在 gate/check.mjs 找到 ${name} 档定义`).toBeTruthy();
    return new Set(
      m![1]
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[A-Z_][A-Z0-9_]*$/.test(s)),
    );
  };
  /**
   * 已知的「更强项替代较弱项」例外：full 用 GUARD（完整性能守卫）替代 check 的 GUARD_DET
   * （仅确定性项）——GUARD 本身已含确定性断言，语义上是覆盖而非遗漏（见 gate/check.mjs 注）。
   * 只此一对，且必须是更强替更弱；除此之外 full 必须逐项包含 check。
   */
  const SUPERSEDE: Record<string, string> = { GUARD_DET: "GUARD" };
  it("check 档的每个检查项，full 档都必须包含（允许被记录在案的更强项替代）", () => {
    const check = tierItems("check");
    const full = tierItems("full");
    const missing = [...check].filter((x) => !full.has(x) && !(SUPERSEDE[x] && full.has(SUPERSEDE[x])));
    expect(
      missing,
      `full 档缺少 check 档的检查项：${missing.join(", ")}（AGENTS §4：full 必须是 check 的超集）`,
    ).toEqual([]);
  });
  it("fast 档的每个检查项，check 档都必须包含", () => {
    const fast = tierItems("fast");
    const check = tierItems("check");
    const missing = [...fast].filter((x) => !check.has(x));
    expect(missing, `check 档缺少 fast 档的检查项：${missing.join(", ")}`).toEqual([]);
  });
});

describe("parseEslintJsonReport：免疫 pnpm 11 前置输出污染", () => {
  it("纯 ESLint JSON 数组直接解析成功", () => {
    expect(parseEslintJsonReport('[{"filePath":"a.ts","errorCount":0,"warningCount":1}]')).toEqual([
      { filePath: "a.ts", errorCount: 0, warningCount: 1 },
    ]);
  });

  it("前置 pnpm Lockfile 提示及带中括号日志行时仍能提取 JSON 报告", () => {
    const raw = [
      "Lockfile is up to date, resolution step is skipped",
      "[info] Done in 50ms",
      '[{"filePath":"b.ts","errorCount":1,"warningCount":2}]',
    ].join("\n");
    expect(parseEslintJsonReport(raw)).toEqual([{ filePath: "b.ts", errorCount: 1, warningCount: 2 }]);
  });

  it("非数组 JSON 或无报告输出返回 null", () => {
    expect(parseEslintJsonReport("Lockfile is up to date\n")).toBeNull();
    expect(parseEslintJsonReport('{"not":"array"}')).toBeNull();
    expect(parseEslintJsonReport("")).toBeNull();
  });

  it("resolveEslintBin 能解析到本仓已安装的 eslint JS 入口，未安装目录返回 null", () => {
    const bin = resolveEslintBin(ROOT);
    expect(bin).toBeTruthy();
    expect(bin!).toMatch(/eslint\.js$/);
    expect(resolveEslintBin(mkdtempSync(join(tmpdir(), "smart-read-no-eslint-")))).toBeNull();
  });
});

describe("formatGateOutput：失败输出保留末尾错误摘要，避免 vitest 失败被前 40 行吞掉", () => {
  const longLog = Array.from({ length: 120 }, (_, i) => `line-${i + 1}`).join("\n");

  it("非失败输出仍取前 40 行", () => {
    const lines = formatGateOutput(longLog, false);
    expect(lines).toHaveLength(40);
    expect(lines[0]).toBe("line-1");
    expect(lines[39]).toBe("line-40");
  });

  it("失败且超 90 行时保留头 10 行 + 省略提示 + 尾 80 行（末行错误完整可见）", () => {
    const lines = formatGateOutput(longLog, true);
    expect(lines).toHaveLength(91);
    expect(lines[0]).toBe("line-1");
    expect(lines[9]).toBe("line-10");
    expect(lines[10]).toContain("省略中间 30 行");
    expect(lines[11]).toBe("line-41");
    expect(lines[90]).toBe("line-120");
  });
});
