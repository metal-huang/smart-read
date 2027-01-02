/**
 * 性能守卫 CLI 的 --runs 下限校验（2026-10-07，台账 runs=1 条，方案 a 拒绝）：显式传退化轮数
 * 时每个指标只剩 ≤1 个样本，轮间极差恒 0，"逐字全等"哨兵永不触发却照样打印全绿——与缺语料
 * 同罪，硬报错。校验在解析处短路、不真跑度量，故本组用例全是秒级；形态沿用 gateChecks.test.ts
 * 的子进程 + argv 注入。tsx 脚本需 --import tsx 引导（与 verify-perf 自身 spawn 度量台同法）。
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VERIFY = join(ROOT, "bench", "verify-perf.ts");

/** 直调 node 跑守卫脚本，返回退出码与合并输出；timeout 兜底——execFileSync 是同步阻塞，vitest 的
 *  timeout 定时器抢不过它，子进程若在 tsx 启动阶段挂死，没这个超时整个测试进程挂住而非判红
 *  （2026-10-07 对抗审查 P2-1）。超时抛异常走 catch：status undefined ⇒ code=-1，断言方向不变 */
const runVerify = (args: string[] = []) => {
  try {
    const out = execFileSync(process.execPath, ["--import", "tsx", VERIFY, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30_000,
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
};

describe("verify-perf --runs 下限（轮间极差探针至少 2 轮才上班）", () => {
  it.each(["1", "0", "-3", "abc", "2.5", ""])("--runs=%s ⇒ 退出 1 且消息点名探针", { timeout: 45_000 }, (v) => {
    const r = runVerify(["--deterministic", `--runs=${v}`]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("探针");
  });
});
