/**
 * MCP Server 组装（设计 §4、PRD §3.1 权威 schema）。
 *
 * 三个语义化工具各一份手写 JSON Schema + 一份 zod strict 校验（未知参数 → -32602，设计 §2.2）；
 * 禁止单工具 + action 枚举路由（AGENTS.md §2.1）。用 low-level Server 而非 McpServer.registerTool：
 * 后者内部 z.object() 默认静默剥离未知参数，无法实现严格拒绝（设计 §5.6）。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Protocol } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ErrorCode, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { handleOutline, handleSearch, handleSection } from "./router.js";
import { CONFIG } from "./config.js";
import { RootsAnchor } from "./roots.js";
import { Runtime } from "./runtime.js";
import type { OutlineArgs, SearchArgs, SectionArgs, ToolName } from "./types.js";

export const SERVER_INFO = { name: "smart-read-mcp", version: "0.1.0" } as const;

/** 与 zod 校验一一对应的对外契约 */
const TOOLS: Array<{
  name: ToolName;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
  argsSchema: z.ZodTypeAny;
  handle: (args: unknown, rt: Runtime, anchor: RootsAnchor) => Promise<unknown>;
}> = [
  {
    name: "smart_read_outline",
    description:
      "返回目标 Markdown 文档的大纲目录与元信息。目录是 Markdown 本身：一行一条，标题原文逐字等于源文件那一行（层级由自带的井号表达），行尾附 {起-止 子节数 规模} 尾注（规模是该节子树内容的 UTF-8 字节数，如 {121-180 3 2000} 即约 2000 字节，与响应里 size_bytes 字段同值同单位）与该节的补充线索词 [tags]——tags 只含正文里超出标题的词（标题已含的词不重复出现；某节 tags 为空说明该节内容基本被标题覆盖），用 tags 判断这节额外讲了什么、要不要下钻。把这一行的标题或尾注行号抄给 smart_read_section 就能读那一节。大目录默认只铺开前两层；每窗受「整次响应 ≤ 40 KB / 目录 ≤ 2000 行」双闸封顶，超限回带续读游标。对任何文件的首次调用必先经过本工具；对无结构文档自动降级并说明原因。每个响应都带 structure_level 字段说明结构提取程度（full=章节树可用 / paragraphs=未检测到标题结构、按段落分组 / none=没有任何结构可给），档位非full 时另带 structure_level_reason 说明原因；失败时另带 error 字段说明失败原因——档位与成败各说各的，structure_level 不代表这次调用失败了。响应回带 doc_version 版本戳：把它原样回传给 smart_read_section（那里必填）就是并发校验，对不上说明文件变了或戳拿错了。响应里 structure.presentation.form 标记本次目录形态：tree=完整铺开；flattened=只铺开前若干层（folded_below_level 给出折叠线，深层节以 children_count 汇总，按响应 hint 用 section+depth=1 逐层展开）或文档无标题结构时的降级平铺；compact=导航成本压过正文时的条目瘦身档（仅正文首行开关打开时可达）。",
    properties: {
      path: {
        type: "string",
        description:
          "目标 Markdown 文件路径（.md/.markdown）。绝对路径直接用；相对路径优先按客户端声明的项目根（roots）解析——恰好一个根下存在即读那份，多个根下都存在会回失败信封请你改用绝对路径；客户端不支持 roots 时按服务端工作目录解析，并在 notices 里声明解析结果",
      },
      outline_from_line: {
        type: "integer",
        description:
          "可选。大纲续读游标，就是源文件行号、从 1 数：上次响应 structure.truncated=true 时，把 structure.next_outline_from_line 原样回传，即从那一行开始接着给目录（与 content_offset 同一套续读契约）。带它续读时 doc_version 必填：戳不符说明目录跨页可能撕裂，会从第一页重取",
      },
      doc_version: {
        type: "string",
        description:
          "版本戳（CAS 并发校验）：本工具响应回带它；仅带 outline_from_line 续读时必填——回传它=并发校验，对不上说明文件变了或戳拿错了，此时游标作废、从第一页重取",
      },
    },
    required: ["path"],
    argsSchema: z
      .object({
        path: z.string().min(1, "path 不能为空"),
        outline_from_line: z.number().int().min(1).optional(),
        doc_version: z.string().min(1, "doc_version 不能为空").optional(),
      })
      .strict()
      .refine((a) => a.outline_from_line === undefined || a.doc_version !== undefined, {
        message: "缺少 doc_version：带 outline_from_line 续读目录时它是必填的版本戳——用上一窗响应里回带的 doc_version",
      }),
    handle: (args, rt, anchor) => handleOutline(args as OutlineArgs, rt, anchor),
  },
  {
    name: "smart_read_section",
    description:
      "读取大纲某一节的内容，入参照抄目录那一行即可：那一行的标题文本，和行尾注 {起-止 子节数 规模} 里的起始行号（给section_line）。标题与行号至少给一个；两个都给时以标题定位、行号当核对。注意目录那一行不含文档坐标，所以 path 必填：这次读的是哪份文档由它锚定。doc_version 必填（原样回传 outline/search 给的戳）；**戳与当前版本不符时本次调用直接失败**，请重取目录拿新戳重试，不要拿旧坐标继续试。行号落在首标题前的散行区（含frontmatter 名片）时直接返回该区域整体原文——它不是章节，此时 section_id 与 section_path 为 null。depth 控制展开子节层级（0=只给本节正文，1/2=连子节一起给，3-6 同理递归展开，受总预算约束）；内容超预算按文档顺序截断并提供 content_offset 续读；响应 payload 里的 direct_bytes 是本节自身直接内容的 UTF-8 字节数、subtree_bytes 是含全部后代的整棵子树字节数（纯容器章节：direct≈0、subtree 巨大——据此判断直读还是下钻）；响应自带 breadcrumb（父节与前后兄弟节的可抄把手 {line, upto, title}，其中 line 照抄给 section_line 即可接着读；upto 只是这节的结束行、供导航，不是入参）与续读提示；下一步提示：叶子节指文档顺序的下一节；容器节给两条：进首个子节（展开）或跳过子树（顺序读）。标题类元数据（children[].title、breadcrumb 的 title、section_path）超 200 码位即截断并带可见标记，截断形态抄回 heading 照常定位。每个响应都带 structure_level 字段说明结构提取程度（full=章节树可用 / paragraphs=未检测到标题结构、按段落分组 / none=没有任何结构），档位非 full 时另带 structure_level_reason 说明原因；失败时另带error 字段说明失败原因——两者各说各的，structure_level 不代表这次调用失败了。",
    properties: {
      heading: {
        type: "string",
        description:
          "目录那一行的标题文本，原样抄（`## 2.1 安装` 或 `2.1 安装` 都行，只认行首的 ATX 井号）。比目录上印出的短的写法按前缀匹配；比目录上印出的长的写法不直接读，回候选清单",
      },
      section_line: {
        type: "integer",
        description:
          "落在目标章节里的任意行号（定位用）：取大纲那一行尾注 {起-止 子节数 规模} 里**左边那个数**。与 heading 至少给一个；两个都给时以 heading 定位、本值必须是该节起始行、作核对",
      },
      doc_version: {
        type: "string",
        description:
          "必填。版本戳（CAS 并发校验，不是定位凭证）：smart_read_outline / smart_read_search 的响应回带它，原样回传=并发校验——对不上说明文件变了或戳拿错了，此时本次调用直接失败，请重取目录拿当前版本的戳重试",
      },
      depth: {
        type: "integer",
        default: 0,
        description:
          "展开深度。0=仅该节标题下直接内容；1=包含一级子节完整内容；2=包含二级子节；3-6 同理继续递归展开更深子节。受总字节预算约束（超预算按文档顺序截断，被截子节在 children 中标注 omitted）",
      },
      content_offset: {
        type: "integer",
        description: "可选。续读偏移量。上次响应 truncated=true 时，将 next_content_offset 原样回传以读取剩余部分",
      },
      start_from_line: {
        type: "integer",
        description:
          "可选。超长节的中途入场：从该行所在段落的起点开始给本节内容（切点仍是段落边界，节首至该行之前的部分不交付、在 notices 声明）。只接受落在本节直接内容内的行号——落进子节会在 notices 递子节把手，落出本节回失败信封；与 content_offset 同给时以 content_offset 为准",
      },
      path: {
        type: "string",
        description:
          "必填。目标 Markdown 文件路径：目录那一行不含文档坐标，读的哪份文档由它锚定。绝对路径直接用；相对路径优先按客户端声明的项目根（roots）解析，客户端不支持时按服务端工作目录解析并在 notices 里声明",
      },
    },
    required: ["path", "doc_version"],
    argsSchema: z
      .object({
        heading: z.string().min(1, "heading 不能为空（抄目录那一行的标题文本，或改用 section_line）").optional(),
        section_line: z.number().int().min(1, "section_line 必须是 1 以上的行号").optional(),
        doc_version: z
          .string({
            required_error:
              "缺少 doc_version：它是版本戳，先调 smart_read_outline 或 smart_read_search 获取，响应里回带",
          })
          .min(1, "doc_version 不能为空"),
        depth: z.number().int().min(0).max(6).optional(),
        content_offset: z.number().int().min(0).optional(),
        start_from_line: z.number().int().min(1, "start_from_line 必须是 1 以上的行号").optional(),
        path: z.string().min(1, "path 不能为空"),
      })
      .strict()
      .refine((a) => a.heading !== undefined || a.section_line !== undefined, {
        message: "heading 与 section_line 至少要给一个：抄目录那一行的标题文本，或尾注 {起-止} 里的起始行",
      }),
    handle: (args, rt, anchor) => handleSection(args as SectionArgs, rt, anchor),
  },
  {
    name: "smart_read_search",
    description:
      "在文档内做结构感知搜索（对标 Grep 的定位工具）：关键词/自然语言均可，返回 grep 式命中清单——一行一条 `行号 方式: 原文`（命中行超长时在查询词出现处聚焦取窗：多词命中各成片段，省略处印 `…[+N matches]…`，N=该处省略的命中次数，切点不切词），方式有三种：exact=该行含全部查询词（可作精确存在性核对的依据）、partial=该行只含部分查询词（多词查询时）、fuzzy=英文拼写容错兜底层找到的变体词；按相关度降序，每条命中的所属节以锚点（`## 标题 {起-止}`）在节变化处标出；命中行号本身就是合法把手，配同一 path 与本响应回带的 doc_version 戳抄给 smart_read_section(section_line=<命中行>) 即可下钻精读（首标题前的散行命中下钻时返回该区域整体原文；戳那里必填，照抄本次调用入参即可）。想粗看命中前后语境用 context=N（前后各 N 行，上限 50）；context 不够看就转 smart_read_section 精读那一节。词法三层检索（匹配不区分大小写；BM25 + CJK bigram + 英文拼写编辑距离兜底；CJK 词不做模糊扩展，零命中即如实给空），零网络；同义改写召回由 v2 本地语义模型提供。搜索范围就是 path 指定的这一份文档，跨文档搜索 v1 不提供。响应回带 doc_version 版本戳：把它原样回传给 smart_read_section（那里必填）就是并发校验，对不上说明文件变了或戳拿错了。每个响应都带 structure_level 字段说明结构提取程度（full=章节树可用 / paragraphs=未检测到标题结构、按段落分组 / none=没有任何结构），档位非 full 时另带 structure_level_reason 说明原因；失败时另带 error 字段说明失败原因（如文件不存在、非 .md、被白名单拒读、超出大小上限）——两者各说各的，structure_level 不代表这次调用失败了。",
    properties: {
      query: {
        type: "string",
        maxLength: CONFIG.searchQueryMaxChars,
        description: `关键词或自然语言问题（最长 ${CONFIG.searchQueryMaxChars} 字符，按 Unicode 码位计）`,
      },
      path: {
        type: "string",
        description:
          "必填。目标 Markdown 文件路径，搜索在该文档内进行。绝对路径直接用；相对路径优先按客户端声明的项目根（roots）解析，客户端不支持时按服务端工作目录解析并在 notices 里声明",
      },
      limit: {
        type: "integer",
        description:
          "可选。最多返回多少条命中，默认 100（最多也是 100，超出按 100 计）。不管有没有截断，响应都带两个数：total_hits=这份文档一共命中多少条，shown_hits=这次实际返回多少条；前者比后者大就是没给完（truncated=true，条数上限或 40 KB 响应上限先撞到哪个就截）",
      },
      context: {
        type: "integer",
        description: "可选。每条命中前后各带 N 行上下文（grep 的 :/- 惯例），默认 0 只给命中行；上限 50，超出按 50 计",
      },
    },
    required: ["query", "path"],
    argsSchema: z
      .object({
        query: z
          .string()
          .min(1, "query 不能为空")
          // 上限按码位计（2026-10-06 台账 P2-8，与 config「码位上限」口径一致）：zod .max 数的是
          // UTF-16 码元，astral 字符会被腰斩拒收；JSON Schema 的 maxLength 本就按码位定义
          .refine(
            (s) => {
              let count = 0;
              for (const c of s) {
                void c;
                if (++count > CONFIG.searchQueryMaxChars) return false;
              }
              return true;
            },
            {
              message: `query 最长 ${CONFIG.searchQueryMaxChars} 字符（按码位计）`,
            },
          ),
        path: z.string().min(1, "path 不能为空"),
        limit: z.number().int().min(1, "limit 至少是 1").optional(),
        context: z.number().int().min(0, "context 不能为负").optional(),
      })
      .strict(),
    handle: (args, rt, anchor) => handleSearch(args as SearchArgs, rt, anchor),
  },
];

/**
 * SDK 的 `Server.setRequestHandler` 对 tools/call 会先拿严格的 `CallToolRequestSchema` parse 一遍请求：
 * `arguments` 整个不是对象（null/数组/字符串——LLM 高发形态）时裸 ZodError 冒到协议层被映射成 -32603
 * （假「内部错误」，本地工程台账『F 条』）。绕开它：直接调基类 Protocol 的 setRequestHandler 注册一把宽松 schema，
 * arguments 的形态校验收进我们自己的 handler，形态错误由我们抛 -32602 说人话。
 * 代价：SDK 顺带做的 CallToolResult 出站校验一并跳过——出参是我们自己构造的信封，本来就可信。
 */
const LooseCallToolRequestSchema = z
  .object({
    method: z.literal("tools/call"),
    params: z.object({ name: z.string(), arguments: z.unknown().optional() }).passthrough(),
  })
  .passthrough();

/**
 * 协议错误：带 `code` 属性的普通 Error，而不是 McpError——McpError 构造时会把「MCP error <code>: 」前缀
 * 烙进 message，客户端收到响应后再烙一次（本地工程台账『H 条』双前缀）；普通 Error + code 让前缀只在客户端出现一次。
 * 协议层取码逻辑只看 `error.code`（protocol.js 的 errorResponse 分支），不查 instanceof。
 */
function protocolError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createSmartReadServer(rt: Runtime = new Runtime()): Server {
  // 裁定 13：遥测默认关、用户配置文件显式开启；sink 随 Runtime 构造按实例装好（开=落盘、关=空操作，
  // 2026-10-06 缺陷 2b 起不再经过模块级单例），写失败静默，绝不影响读取
  // §三-7（同日）：便利字段写错形态的回退提醒在启动时 stderr 点名——stderr 是 stdio 服务唯一合法输出通道
  for (const w of rt.policy.warnings) {
    console.error(`[smart-read-mcp] 配置提醒：${w}（${rt.policy.configPath}）`);
  }
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

  // 反斜杠静默无响应条止血（2026-10-05）：SDK stdio 层 JSON.parse 失败时该行已从 buffer 消费、
  // 请求 id 未知，物理上回不了 error 响应（shared/stdio.js deserializeMessage → Protocol._onerror 链）。
  // 挂上 onerror 至少把错误打进 stderr 留证，消灭"静默"——只打日志，不改任何响应语义。
  server.onerror = (error) => {
    console.error("[smart-read-mcp] 协议层错误（该行无法回响应，多为非法 JSON 请求）:", error);
  };

  // 裁定 29（2026-10-01）：相对路径锚定客户端 roots 项目根；懒加载，首次相对路径才发 roots/list
  const anchor = new RootsAnchor(server);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: "object" as const, properties: t.properties, required: t.required },
    })),
  }));

  Protocol.prototype.setRequestHandler.call(
    server,
    LooseCallToolRequestSchema,
    async (request: { params: { name: string; arguments?: unknown } }) => {
      const { name, arguments: rawArgs } = request.params;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        throw protocolError(
          ErrorCode.InvalidRequest,
          `未知工具: ${name}（本 Server 仅暴露 ${TOOLS.map((t) => t.name).join(" / ")}）`,
        );
      }
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        const kind = rawArgs === null ? "null" : Array.isArray(rawArgs) ? "数组" : `原始类型 ${typeof rawArgs}`;
        throw protocolError(ErrorCode.InvalidParams, `arguments 必须是对象（键值对），这次收到的是 ${kind}`);
      }
      const parsed = tool.argsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; ");
        throw protocolError(ErrorCode.InvalidParams, `参数校验失败 → ${detail}`);
      }
      const envelope = await tool.handle(parsed.data, rt, anchor);
      return { content: [{ type: "text" as const, text: JSON.stringify(envelope) }] };
    },
  );

  return server;
}
