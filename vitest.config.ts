import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // 并行 pre-commit 与 Windows CI 下多子进程/大文档用例需留足超时；同时限制 Windows 下 fork 并发数，
    // 避免多核默认满开 worker 与 eslint/tsc/depcruise 抢占进程创建引发 tinypool onTaskUpdate 超时与子进程雪崩。
    testTimeout: 45_000,
    ...(process.platform === "win32" ? { poolOptions: { forks: { maxForks: 4, minForks: 1 } } } : {}),
  },
});
