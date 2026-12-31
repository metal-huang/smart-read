#!/usr/bin/env node
/**
 * 兼容入口：直接运行 `node dist/index.js` 启动 MCP stdio 服务。
 * 推荐的统一命令入口为 `smart-read serve`（见 src/cli/index.ts）。
 */
import { startStdioServer } from "./stdio.js";

startStdioServer().catch((error: unknown) => {
  console.error("[smart-read] Startup failed:", error);
  process.exit(1);
});
