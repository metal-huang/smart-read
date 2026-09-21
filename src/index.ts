#!/usr/bin/env node
/**
 * 入口：stdio transport 启动（设计 §2.1 进程退出约束）。
 * SIGINT/SIGTERM 干净退出（exit code 0），不遗留悬挂句柄。
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSmartReadServer } from "./server.js";
import { warmEncoder } from "./tokenEstimator.js";

async function main(): Promise<void> {
  warmEncoder(); // 词表构建挪到启动，避免第一次工具调用背 0.4 秒（设计 M2.5 §3.2-6）
  const server = createSmartReadServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async (): Promise<void> => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((error: unknown) => {
  console.error("[smart-read-mcp] 启动失败:", error);
  process.exit(1);
});
