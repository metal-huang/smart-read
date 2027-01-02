import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // 并行 pre-commit 与 Windows CI 下多子进程/大文档用例会超过默认 5s；设 20s 既防误红又保留死循环兜底
    testTimeout: 20_000,
  },
});
