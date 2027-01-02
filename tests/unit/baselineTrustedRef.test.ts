/**
 * B1-6：基线完整性守卫的可信基线。CI 干净检出时工作区等于 HEAD，已提交的放宽若只比 HEAD 会假绿。
 * 临时仓放 tests/.tmp，子进程剥掉 GIT_*，避免 pre-commit 导出的 GIT_DIR 把命令打回真实仓。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TMP_PARENT = fileURLToPath(new URL("../.tmp/", import.meta.url));
mkdirSync(TMP_PARENT, { recursive: true });
const TMP = mkdtempSync(join(TMP_PARENT, "baseline-trusted-"));
const GUARD = join(ROOT, "gate/baseline-integrity.mjs");

const gitEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_") && k !== "SMART_READ_BASELINE_REF"),
  );

const gitIn = (dir: string, args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: gitEnv() }).trim();

const lintJson = (max: number) =>
  JSON.stringify(
    { max_warnings: max, measured_warnings: max, tool_version: "v10.11.0", scan_args: "eslint ." },
    null,
    2,
  ) + "\n";

const dupJson = () => readFileSync(join(ROOT, "gate/dup_baseline.json"), "utf8");

function seedRepo(maxWarnings: number): string {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, "repo-"));
  gitIn(dir, ["init", "-q"]);
  gitIn(dir, ["config", "user.email", "gate@test.invalid"]);
  gitIn(dir, ["config", "user.name", "gate-test"]);
  mkdirSync(join(dir, "gate"), { recursive: true });
  writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(maxWarnings));
  writeFileSync(join(dir, "gate/dup_baseline.json"), dupJson());
  gitIn(dir, ["add", "gate/lint_baseline.json", "gate/dup_baseline.json"]);
  gitIn(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

function runGuard(dir: string, args: string[] = [], env: Record<string, string> = {}) {
  try {
    const out = execFileSync(process.execPath, [GUARD, `--root=${dir}`, ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...gitEnv(), ...env },
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

function withRepo(maxWarnings: number, body: (dir: string) => void): void {
  const dir = seedRepo(maxWarnings);
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("baseline-integrity 可信基线（CI 不能只比 HEAD）", { timeout: 45_000 }, () => {
  it("已提交的放宽：只比 HEAD 会通过，带 --base 必须判红", () => {
    withRepo(10, (dir) => {
      const base = gitIn(dir, ["rev-parse", "HEAD"]);
      writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(99));
      gitIn(dir, ["add", "gate/lint_baseline.json"]);
      gitIn(dir, ["commit", "-q", "-m", "loosen"]);
      const headOnly = runGuard(dir);
      expect(headOnly.code, headOnly.out).toBe(0);
      const trusted = runGuard(dir, [`--base=${base}`]);
      expect(trusted.code, trusted.out).toBe(1);
      expect(trusted.out).toContain("变松");
      expect(trusted.out).toContain("可信基线");
    });
  });

  it("环境变量 SMART_READ_BASELINE_REF 与 --base 同效", () => {
    withRepo(10, (dir) => {
      const base = gitIn(dir, ["rev-parse", "HEAD"]);
      writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(40));
      gitIn(dir, ["add", "gate/lint_baseline.json"]);
      gitIn(dir, ["commit", "-q", "-m", "loosen"]);
      const r = runGuard(dir, [], { SMART_READ_BASELINE_REF: base });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("max_warnings");
    });
  });

  it("可信基线 SHA 不在本地 ⇒ 退出 1，不回退成只比 HEAD", () => {
    withRepo(10, (dir) => {
      const r = runGuard(dir, ["--base=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("不在本地");
      expect(r.out).not.toContain("通过");
    });
  });

  it("全零 SHA ⇒ 跳过（非通过），不打印通过", () => {
    withRepo(10, (dir) => {
      const r = runGuard(dir, ["--base=0000000000000000000000000000000000000000"]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("跳过（非通过）");
      expect(r.out).not.toContain("通过 ✓");
    });
  });

  it("全零 SHA 仍检查工作区是否松于 HEAD", () => {
    withRepo(10, (dir) => {
      writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(50));
      const r = runGuard(dir, ["--base=0000000000000000000000000000000000000000"]);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("变松");
    });
  });

  it("外层已设置主仓可信基线时，临时仓只比 HEAD 的用例不被带偏", () => {
    const previous = process.env.SMART_READ_BASELINE_REF;
    process.env.SMART_READ_BASELINE_REF = "c6e37a48ef0fd2bb402424f2bc46f6ae5a5aeb97";
    try {
      withRepo(10, (dir) => {
        const r = runGuard(dir);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain("通过");
      });
    } finally {
      if (previous === undefined) delete process.env.SMART_READ_BASELINE_REF;
      else process.env.SMART_READ_BASELINE_REF = previous;
    }
  });

  it("相邻合法样本：基线未放宽时带可信基线仍通过", () => {
    withRepo(10, (dir) => {
      const base = gitIn(dir, ["rev-parse", "HEAD"]);
      writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(8));
      gitIn(dir, ["add", "gate/lint_baseline.json"]);
      gitIn(dir, ["commit", "-q", "-m", "tighten"]);
      const r = runGuard(dir, [`--base=${base}`]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("通过");
    });
  });

  it("本地未提交改松：不传可信基线时仍对 HEAD 判红", () => {
    withRepo(10, (dir) => {
      writeFileSync(join(dir, "gate/lint_baseline.json"), lintJson(50));
      const r = runGuard(dir);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("HEAD");
      expect(r.out).toContain("变松");
    });
  });
});
