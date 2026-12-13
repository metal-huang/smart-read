/**
 * MCP stdio 服务启动器（由 `smart-read serve` 与 `dist/index.js` 共用）。
 * SIGINT/SIGTERM 干净退出（exit code 0），不遗留悬挂句柄。
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSmartReadServer } from "./server.js";
import { Runtime } from "./runtime.js";
import { resolveTagTokenizer } from "./search/wordTokenizer.js";
import { resolveEncodingDetector } from "./pipeline/encodingDetector.js";

export async function startStdioServer(): Promise<void> {
  const rt = new Runtime();
  // tagTokenizer 按配置解析（DESIGN 20261009 裁定 T3）：jieba 探测是动态 import，必须在首个请求前回填完成
  const { tokenizer, warning } = await resolveTagTokenizer(rt.policy.convenience.tagTokenizer);
  rt.tagTokenizer = tokenizer;
  if (warning) console.error(`[smart-read] 配置提醒：${warning}（${rt.policy.configPath}）`);

  // 编码探测器（DESIGN 20261116 非UTF8编码处理 §四-4）：chardet 探测同样在首个请求前回填完成
  const encoding = await resolveEncodingDetector(rt.policy.convenience.encodingDetector);
  rt.encodingDetector = encoding.detector;
  if (encoding.warning) console.error(`[smart-read] 配置提醒：${encoding.warning}（${rt.policy.configPath}）`);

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
