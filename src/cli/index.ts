#!/usr/bin/env node
/**
 * `smart-read` 可执行入口（DESIGN 20261114_配套CLI与MCP能力对齐 §3/§5.4）。
 * 与 `smart-read-mcp`（`src/index.ts`，stdio 服务入口）并存，互不影响：
 * 本文件只做进程级接线——解析 argv、调 `runCli`、写 stdout/stderr、置退出码。
 *
 * stdout 只放内容，诊断一律走 stderr（§4.1）。不交互、不等待输入、不写临时文件（§4.4）。
 */
import { parseArgs, USAGE } from "./args.js";
import { EXIT_USAGE, runCli } from "./main.js";

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    // 用法错误：一行原因 + 用法块，全进 stderr；退出码 2（§4「退出码与 -o」）
    process.stderr.write(`smart-read: ${parsed.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const result = await runCli(parsed.options);
  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  for (const line of result.stderr) process.stderr.write(`${line}\n`);
  return result.code;
}

main()
  .then((code) => {
    // 显式 exitCode 而非 process.exit()：让 stdout/stderr 的写缓冲自然排空，
    // 管道末端是 head 之类提前关闭的读者时也不会截断已有输出
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`smart-read: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_USAGE;
  });
