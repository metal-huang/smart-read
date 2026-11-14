/**
 * CLI 端到端测试的进程助手。
 *
 * 为什么一律 spawn 真进程而不是 in-process 调 `runCli`：
 * ① `-o`、stdout 是否安静、退出码三档，都是**进程级**事实，in-process 调不到；
 * ② 生产入口 `createRuntime()` 里是裸 `new Runtime()`，会读执行机本人的 `~/.smartread/config.json`
 *   （缺陷 2，2026-10-06）。spawn 时把 HOME/USERPROFILE 指到临时假家目录，才与开发者本人隔离；
 * ③ 用 tsx 直跑 `src/cli/index.ts` 而非 dist 产物：测试不该依赖先跑 build。
 *
 * 走 `--import tsx` 与 tests/unit/perfGuard.test.ts、tests/integration/stdio-error-hook.test.ts 同法。
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

/** 生产入口（与 bin 指向同一个文件） */
const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));

/** 测试专用临时根：与其它套件的 .tmp 子目录平级，各自独占 */
export const TMP = fileURLToPath(new URL("../.tmp/cli/", import.meta.url));
/** 假家目录：CLI 子进程读不到开发者本人的 ~/.smartread/config.json（遥测/白名单/首行开关都不串味） */
export const FAKE_HOME = fileURLToPath(new URL("../.tmp/cli/home/", import.meta.url));

export interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * 跑一次 CLI。`code` 取退出码；被信号杀掉时 Node 给 null，这里折成 -1，
 * 让"进程没正常退出"在断言里显式可见，而不是伪装成 0。
 */
function exitCodeOf(error: Error | null): number {
  if (error === null) return 0;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : -1;
}

export function runCliProcess(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", CLI_ENTRY, ...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        // 假家目录 + 固定 LANG：tags 切词与配置读取都不受执行机影响
        env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME },
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, code: exitCodeOf(error) });
      },
    );
  });
}
