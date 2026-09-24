#!/usr/bin/env node
/**
 * 入口：stdio transport 启动（设计 §2.1 进程退出约束）。
 * SIGINT/SIGTERM 干净退出（exit code 0），不遗留悬挂句柄。
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSmartReadServer } from "./server.js";

async function main(): Promise<void> {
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
