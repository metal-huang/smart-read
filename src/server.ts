/**
 * MCP Server 组装（设计 §4）：
 * 使用 low-level Server + 手写 JSON Schema（tools/list 精确暴露 PRD §3.1 契约），
 * 入参用 zod strict 校验——未知参数在协议层拒绝（-32602，设计 §2.2 错误分层）。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { handleSmartRead } from "./router.js";
import { SessionManager } from "./session/sessionManager.js";

export const SERVER_INFO = { name: "smart-read-mcp", version: "0.1.0" } as const;

/** PRD §3.1 工具契约（与 zod schema 保持同步） */
const TOOL_DEFINITION = {
  name: "smart_read",
  description:
    "结构感知的渐进式文档阅读工具。首次调用返回文档大纲与元信息；后续调用按 section_id 逐层下钻获取内容。对无结构文档自动降级为摘要/片段模式。",
  inputSchema: {
    type: "object" as const,
    properties: {
      path: { type: "string", description: "目标 Markdown 文件的绝对路径或相对路径（.md/.markdown）" },
      action: {
        type: "string",
        enum: ["overview", "read_section", "search", "status"],
        description:
          "overview=获取/刷新大纲（首次调用或显式请求）；read_section=按 section_id 读取内容，depth 控制展开层级，content_offset 续读截断部分；search=在当前文档内做结构感知搜索；status=查询当前阅读会话状态",
        default: "overview",
      },
      section_id: { type: "string", description: "read_section 时必填。来自 overview 响应中的稳定章节 ID" },
      depth: {
        type: "integer",
        description:
          "read_section 的展开深度。0=仅该节标题下直接内容；1=包含一级子节完整内容；2=包含二级子节。受总 token 预算约束（超预算按文档顺序截断，被截子节在 children 中标注 omitted）。默认 0",
        default: 0,
      },
      query: { type: "string", description: "search 时必填的关键词或自然语言问题" },
      session_id: {
        type: "string",
        description: "可选。不传则由 Server 自动生成并在响应中返回，Agent 后续调用应携带",
      },
      content_offset: {
        type: "integer",
        description:
          "可选。续读偏移量。上次 read_section 响应 truncated=true 时，将 next_content_offset 原样回传以读取剩余部分",
      },
    },
    required: ["path"],
  },
} as const;

/** 与 TOOL_DEFINITION.inputSchema 同步的 strict 校验（未知参数 → -32602） */
const ArgsSchema = z
  .object({
    path: z.string().min(1, "path 不能为空"),
    action: z.enum(["overview", "read_section", "search", "status"]).default("overview"),
    section_id: z.string().optional(),
    depth: z.number().int().min(0).max(6).optional(),
    query: z.string().optional(),
    session_id: z.string().optional(),
    content_offset: z.number().int().min(0).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    // 按动作的必填参数（PRD §3.1）：缺必填 → 协议层 -32602，而非 in-band
    if (args.action === "read_section" && args.section_id === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["section_id"], message: "action=read_section 时 section_id 必填" });
    }
    if (args.action === "search" && args.query === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["query"], message: "action=search 时 query 必填" });
    }
  });

export function createSmartReadServer(sessions: SessionManager = new SessionManager()): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [TOOL_DEFINITION],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    if (name !== TOOL_DEFINITION.name) {
      throw new McpError(ErrorCode.InvalidRequest, `未知工具: ${name}（本 Server 仅暴露 smart_read）`);
    }
    const parsed = ArgsSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new McpError(ErrorCode.InvalidParams, `参数校验失败 → ${detail}`);
    }
    const envelope = await handleSmartRead(parsed.data, sessions);
    return { content: [{ type: "text", text: JSON.stringify(envelope) }] };
  });

  return server;
}
