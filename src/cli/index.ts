#!/usr/bin/env node
/**
 * `smart-read` 统一可执行入口（CLI 阅读 + `smart-read serve` MCP stdio 服务）。
 * 本文件只做进程级接线：遇到 `serve` 子命令即拉起 stdio MCP 服务；其余交 `parseArgs` / `runCli`。
 *
 * stdout 只放内容，诊断一律走 stderr（§4.1）。不交互、不等待输入、不写临时文件（§4.4）。
 *
 * ## EPIPE（2026-11-14 审查返修）
 *
 * `smart-read big.md | head -1` 会让下游在读够第一行后关闭管道，随后的 write 抛 EPIPE。
 * 这在管道里是**正常终止**，不是错误：不吞掉它，Node 会打一段未捕获异常栈到 stderr，
 * 用户以为 CLI 崩了。只吞 EPIPE（`EPIPE` / `ERR_STREAM_DESTROYED`），
 * 其余写错误（ENOSPC、EACCES…）照常上抛——那些是真故障，静默掉就等于谎报成功。
 */
import { parseArgs, USAGE } from "./args.js";
import { EXIT_USAGE, runCli } from "./main.js";
import { startStdioServer } from "../stdio.js";
import { PACKAGE_VERSION } from "../version.js";

/** 下游提前关管道时的错误码：管道场景的正常终止 */
function isBrokenPipe(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

/** 写流并把 EPIPE 转成"安静收工"；返回 false 表示管道已断，后续写入不必再试 */
function writeChunk(stream: NodeJS.WriteStream, chunk: string): boolean {
  try {
    stream.write(chunk);
    return true;
  } catch (error) {
    if (isBrokenPipe(error)) return false;
    throw error;
  }
}

/** 处理顶层元旗标（--help / --version）：命中返回退出码，否则返回 null 交常规动作处理 */
function handleMetaFlag(argv: string[]): number | null {
  const first = argv[0];
  if (first !== "--help" && first !== "-h" && first !== "--version" && first !== "-v") return null;
  if (argv.length > 1) {
    writeChunk(process.stderr, `smart-read: "${first}" takes no extra arguments\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const output = first === "--help" || first === "-h" ? `${USAGE}\n` : `smart-read ${PACKAGE_VERSION}\n`;
  writeChunk(process.stdout, output);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const metaCode = handleMetaFlag(argv);
  if (metaCode !== null) return metaCode;
  if (argv[0] === "serve") {
    if (argv.length > 1) {
      writeChunk(process.stderr, `smart-read: "serve" takes no extra arguments\n${USAGE}\n`);
      return EXIT_USAGE;
    }
    await startStdioServer();
    return 0;
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    // 用法错误：一行原因 + 用法块，全进 stderr；退出码 2（DESIGN §4「退出码」）
    writeChunk(process.stderr, `smart-read: ${parsed.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const result = await runCli(parsed.options);
  if (result.stdout.length > 0 && !writeChunk(process.stdout, result.stdout)) {
    // 管道已断：内容没人接了，诊断也不必再写，按成功收工（与 head/grep 的惯例一致）
    return 0;
  }
  for (const line of result.stderr) {
    if (!writeChunk(process.stderr, `${line}\n`)) break;
  }
  return result.code;
}

/**
 * 流级兜底：写缓冲排空是异步的，`writeChunk` 的 try/catch 拦不到延迟抛出的 error 事件。
 * 两个流都挂一次——管道末端提前关闭时这是唯一能接到 EPIPE 的地方。
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: unknown) => {
    if (isBrokenPipe(error)) return;
    throw error;
  });
}

main()
  .then((code) => {
    // 显式 exitCode 而非 process.exit()：让 stdout/stderr 的写缓冲自然排空，
    // 管道末端是 head 之类提前关闭的读者时也不会截断已有输出
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    writeChunk(process.stderr, `smart-read: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_USAGE;
  });
