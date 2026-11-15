#!/usr/bin/env node
/**
 * 入口：stdio transport 启动（设计 §2.1 进程退出约束）。
 * SIGINT/SIGTERM 干净退出（exit code 0），不遗留悬挂句柄。
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSmartReadServer } from "./server.js";
import { Runtime } from "./runtime.js";
import { resolveTagTokenizer } from "./search/wordTokenizer.js";
import { resolveEncodingDetector } from "./pipeline/encodingDetector.js";

async function main(): Promise<void> {
  const rt = new Runtime();
  // tagTokenizer 按配置解析（DESIGN 20261009 裁定 T3）：jieba 探测是动态 import，只能在异步入口做；
  // 必须在首个请求前回填完成。显式 jieba 不可用的回退在此 stderr 点名（与 server.ts 的配置提醒同款前缀）
  const { tokenizer, warning } = await resolveTagTokenizer(rt.policy.convenience.tagTokenizer);
  rt.tagTokenizer = tokenizer;
  if (warning) console.error(`[smart-read-mcp] 配置提醒：${warning}（${rt.policy.configPath}）`);

  // 编码探测器（DESIGN 20261116 非UTF8编码处理 §四-4）：chardet 探测是动态 import，只能在异步入口做；
  // 必须在首个请求前回填完成。显式 chardet 不可用的回退在此 stderr 点名（与上面同款前缀）。
  const encoding = await resolveEncodingDetector(rt.policy.convenience.encodingDetector);
  rt.encodingDetector = encoding.detector;
  if (encoding.warning) console.error(`[smart-read-mcp] 配置提醒：${encoding.warning}（${rt.policy.configPath}）`);

  const server = createSmartReadServer(rt);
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
