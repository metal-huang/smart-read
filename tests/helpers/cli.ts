/**
 * CLI 端到端测试的进程助手。
 *
 * 为什么一律 spawn 真进程而不是 in-process 调 `runCli`：
 * ① 退出码三档、stdout 与 stderr 是否混流、EPIPE 收工，都是**进程级**事实，in-process 调不到；
 * ② 生产入口 `createRuntime()` 里是裸 `new Runtime()`，会读执行机本人的 `~/.smartread/config.json`
 *   （缺陷 2，2026-10-06）。spawn 时把 HOME/USERPROFILE 指到临时假家目录，才与开发者本人隔离；
 * ③ 用 tsx 直跑 `src/cli/index.ts` 而非 dist 产物：测试不该依赖先跑 build。
 *
 * （CLI 自 2026-11-16 起只读、无 `-o`，故这里没有"写文件落点"这类断言对象；
 * 存文件由调用方 shell 重定向，属调用方行为，不由本 helper 观察。）
 *
 * 走 `--import tsx` 与 tests/unit/perfGuard.test.ts、tests/integration/stdio-error-hook.test.ts 同法。
 */
import { execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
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

/**
 * 真 shell 重定向：把子进程 stdout 直接接到一个打开的文件描述符上。
 *
 * 这才是 `smart-read … > out.md` 的真实机制——shell 就是这么干的：打开文件、把 fd 1 指过去、
 * 让进程往它写。早先用 `writeFileSync(plain.stdout)` 再读回来比，等价于"把字符串写进文件再读"，
 * 完全不经过子进程的 stdout，对 BOM、编码、行终止符转换一类问题会假绿（2026-11-16 审查 P2-2）。
 *
 * 实现用 `stdio: ["ignore", fd, "pipe"]`：Node 把该 fd 直接交给子进程当 stdout，
 * 中间不经本进程的字符串解码，因此落盘字节就是进程真写出的字节。
 * 返回 stderr 与退出码；文件内容由调用方用 Buffer 读出来逐字节比较。
 */
export function runCliWithStdoutToFile(
  args: string[],
  filePath: string,
  timeoutMs = 60_000,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const fd = openSync(filePath, "w");
    const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
      stdio: ["ignore", fd, "pipe"],
      env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME },
    });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill();
    }, timeoutMs);
    // stdio 第 3 项是 "pipe"，故 stderr 一定存在；`!` 只为满足类型收窄
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      settled = true;
      clearTimeout(timer);
      // 子进程退出后关闭本侧 fd：Windows 上不关会让后续读文件偶发占用
      closeSync(fd);
      resolve({ code: code ?? -1, stderr });
    });
  });
}

/**
 * 真 EPIPE 场景：跑 CLI，读到**第一块** stdout 就销毁读端，模拟 `| head -1`。
 *
 * 为什么不能只用 `runCliProcess`：那个走 `execFile`，会把 stdout 全部读完才回调——
 * 进程永远遇不到"下游提前关闭"，EPIPE 分支一次都不会进。要真触发，必须自己持有
 * 子进程的 stdout 流并在中途 `destroy()`。
 *
 * 返回的 `sawBrokenPipe` 表示子进程是否真的走到了写失败分支（收到 EPIPE 类错误）；
 * 它是 `false` 也不算失败——输出小到一次 write 就写完时，进程可能在销毁前已经结束。
 * 断言该看的是"进程安静收工"：退出码 0 且 stderr 无异常栈。
 */
export interface EarlyCloseResult {
  code: number;
  stderr: string;
  firstLine: string;
  /** 子进程写端是否报过 EPIPE（尽力观测，不作为硬断言） */
  sawBrokenPipe: boolean;
}

export function runCliWithEarlyStdoutClose(args: string[], timeoutMs = 60_000): Promise<EarlyCloseResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME },
    });
    let stderr = "";
    let firstLine = "";
    let sawBrokenPipe = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) child.kill();
    }, timeoutMs);

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("error", (error: NodeJS.ErrnoException) => {
      // 读端被我们自己销毁后，Node 可能在本侧报 ERR_STREAM_DESTROYED——那是预期现象
      if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") sawBrokenPipe = true;
    });
    child.stdout.once("data", (chunk: Buffer) => {
      firstLine = chunk.toString("utf8").split("\n")[0];
      // 模拟 head 读够就关：销毁读端，让写端下一次 write 撞 EPIPE
      child.stdout.destroy();
    });
    child.on("close", (code) => {
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr, firstLine, sawBrokenPipe });
    });
  });
}
