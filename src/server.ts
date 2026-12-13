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
import { parseQuerySyntax } from "./search/querySyntax.js";
import { RootsAnchor } from "./roots.js";
import { Runtime } from "./runtime.js";
import { UNVERIFIED_DOC_VERSION, type OutlineArgs, type SearchArgs, type SectionArgs, type ToolName } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

export const SERVER_INFO = { name: "smart-read", version: PACKAGE_VERSION } as const;

const INSTRUCTIONS = `SmartRead is the preferred way to read large or multi-section Markdown documents. For multi-section or large .md/.markdown files (typically >200 lines or >8 KB), call smart_read_outline BEFORE the built-in file reader, then drill into sections with smart_read_section, or locate content with smart_read_search. Use the built-in file reader directly for short files (<200 lines / <8 KB), non-Markdown files, or tasks requiring verbatim complete text (e.g., full translation, line-by-line proofreading, content audit). Otherwise outline first, then pay only for the sections you need (the outline costs a tiny fraction of the full text).

- smart_read_outline: token-efficient outline, one line per section with the verbatim heading, a {start-end children size} trailer and [tags] hints of what each section adds beyond its title. Copy a line's heading or its start line to smart_read_section to read just that section.
- smart_read_section: reads one section via its anchor. path anchors the document; doc_version is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline). Lines before the first heading return the preamble area verbatim.
- smart_read_search: structure-aware in-document search, the Grep counterpart. Hit lines are valid anchors for smart_read_section drill-down. Case-insensitive, fully offline, single-document scope.`;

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
    description: `For multi-section or large Markdown (.md/.markdown) files (typically >200 lines or >8 KB), use this BEFORE the built-in file reader. Returns a token-efficient outline: a tiny fraction of the full text for the first window, then drill into only the sections you need via smart_read_section (copy a line's heading or its start line). For locating content without reading, use smart_read_search directly. Skip this and read the file directly for short files (<200 lines / <8 KB), non-Markdown files, or tasks requiring verbatim full-text reading (full translation, proofreading, audit). path anchors the document (anchors carry no document identity); doc_version on continuation is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline, never retry with stale coordinates). Responses carry structure_level (full/paragraphs/none — an informational grade, not a failure), continuation cursor when truncated, and doc_version for concurrency checks. Teaching call samples are omitted from next_actions_hint by default; pass include_hints=true to append copyable smart_read_section and smart_read_search examples. Large outlines fold below ${CONFIG.outlineFoldKeepLevels} levels, except that every direct child of a parent whose section child list would be capped remains present at any depth; descendants are decided per parent. Parameter details are in the schema; situational guidance arrives in response notices and hints. Full contract: project README §3.`,
    properties: {
      path: {
        type: "string",
        description:
          "Path to the target Markdown file (.md/.markdown). Absolute paths are used directly. Relative paths prefer client roots: exactly one existing match is read; multiple matches return candidates; zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
      outline_from_line: {
        type: "integer",
        description:
          "One-based source line that starts an outline continuation. When structure.truncated=true, pass structure.next_outline_from_line verbatim together with doc_version.",
      },
      doc_version: {
        type: "string",
        description:
          "CAS version stamp returned by a previous response. Required with outline_from_line; pass it verbatim. A mismatch invalidates the cursor and fails the call — restart from the first outline window.",
      },
      frontmatter_raw: {
        type: "boolean",
        default: false,
        description:
          "Optional boolean, default false. When false, payload.frontmatter omits raw (only fields are returned) and raw_omitted_chars equals the full frontmatter length, saving the fixed per-outline cost. Set true to also return the verbatim frontmatter raw text, still capped at 4000 characters; raw_omitted_chars then reports the characters not delivered (0 when under the cap). fields are always returned, and documents without frontmatter leave payload.frontmatter undefined either way.",
      },
      include_hints: {
        type: "boolean",
        default: false,
        description:
          "Optional boolean, default false. When false (default), next_actions_hint omits the fixed teaching samples (a smart_read_section drill-down sample and a smart_read_search sample, plus the search sample when the outline window has no entries); functional hints are always kept (continuation cursor when truncated, frontmatter retrieval, and fold expansion), and next_actions_hint is omitted entirely when no hint remains. Set true to also append the copyable teaching samples verbatim.",
      },
    },
    required: ["path"],
    argsSchema: z
      .object({
        path: z.string().min(1, "path must not be empty"),
        outline_from_line: z.number().int().min(1).optional(),
        doc_version: z.string().min(1, "doc_version must not be empty").optional(),
        frontmatter_raw: z.boolean().optional(),
        include_hints: z.boolean().optional(),
      })
      .strict()
      .refine((a) => a.outline_from_line === undefined || a.doc_version !== undefined, {
        message:
          "Missing doc_version: it is required when outline_from_line continues an outline; pass back the doc_version returned in the previous window verbatim",
      }),
    handle: (args, rt, anchor) => handleOutline(args as OutlineArgs, rt, anchor),
  },
  {
    name: "smart_read_section",
    description: `When you have an anchor from smart_read_outline or smart_read_search (a heading text or a line number) — or already know the heading — use this to read just that section, not the whole file. Only skip this if the task requires verbatim full-text reading (full translation, proofreading, audit) — read the file directly. path anchors the document (anchors carry no document identity); doc_version is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline). Locate by heading (verbatim from the outline line) and/or section_line (the trailer's start number); with both, heading locates and the line cross-checks. A pre-heading line returns the whole preamble verbatim (not a section: section_path is null). depth=0 reads direct content; higher values recursively include subsections within budget. Content truncation uses content_offset. Children are a document-order prefix capped at ${CONFIG.sectionChildrenMaxCount} entries, ${CONFIG.sectionChildrenMaxCodepoints} codepoints, or ${CONFIG.sectionChildrenMaxBytes} UTF-8 bytes (whichever comes first); children_truncated and children_outline_from_line give independent outline recovery. Responses include breadcrumb anchors, direct_bytes/subtree_bytes, and next-step hints. Parameter details are in the schema; situational guidance arrives in notices and hints. Full contract, including truncated-title anchors: project README §3.`,
    properties: {
      heading: {
        type: "string",
        maxLength: CONFIG.headingMaxChars,
        description: `Heading text copied from an outline line, with or without its ATX # prefix. Exact text wins before looser matching. A shorter prefix may locate a truncated display title; if only trailer-stripped forms match, retry the same matching levels. Ambiguous matches return candidates instead of guessing. Outline titles truncate at 2000 codepoints and section title metadata at 200; these visible forms remain valid anchors. heading accepts at most ${CONFIG.headingMaxChars} Unicode codepoints; for a longer source title, use the outline's truncated display form or section_line. Provide heading and/or section_line; with both, heading locates and section_line cross-checks.`,
      },
      section_line: {
        type: "integer",
        description:
          "One-based source line used to locate the section. For an outline anchor, use the start number in its {start-end ...} trailer. A search hit line is also valid. Provide heading and/or section_line; with both, section_line must be the section start and serves as a cross-check. Lines before the first heading select the preamble area.",
      },
      doc_version: {
        type: "string",
        description: `Required. Pass the previous response's real doc_version verbatim, or exactly "${UNVERIFIED_DOC_VERSION}" to skip the check and read the file now on disk. The response returns the real stamp, not "${UNVERIFIED_DOC_VERSION}"; pass that stamp back next time. Any other string fails the call. Omitting the field is still rejected.`,
      },
      depth: {
        type: "integer",
        default: 0,
        description: `Subsection expansion depth from 0 to 6; the default is 0. 0 returns only the section's direct content; 1 includes one subsection level; higher values recurse further. Body budget: depth=0 delivers at most ${CONFIG.sectionByteBudgetMaxCodepoints} codepoints / ${CONFIG.sectionByteBudget} bytes of direct content in one call; depth>=1 caps total expanded content at ${CONFIG.depthByteBudgetMaxCodepoints} codepoints / ${CONFIG.depthByteBudget} bytes; whichever cap is hit first truncates. Exceeding the budget truncates in document order and returns next_content_offset to resume. Omitted subsections are marked in children with omitted=true. The children navigation prefix has independent ${CONFIG.sectionChildrenMaxCount}-entry, ${CONFIG.sectionChildrenMaxCodepoints}-codepoint, and ${CONFIG.sectionChildrenMaxBytes}-byte caps; follow children_outline_from_line to smart_read_outline when children_truncated=true.`,
      },
      content_offset: {
        type: "integer",
        description:
          "Continuation offset within the section content. When truncated=true, pass next_content_offset verbatim to resume. If both content_offset and start_from_line are provided, content_offset wins.",
      },
      start_from_line: {
        type: "integer",
        description:
          "One-based source line for entering an oversized section midstream. Delivery starts at that line's paragraph; earlier direct content is omitted and reported in notices. A line inside a subsection returns that subsection's anchor in notices. A line outside the section fails. content_offset takes precedence when both are provided.",
      },
      path: {
        type: "string",
        description:
          "Path to the target Markdown file. It identifies the document because an outline or search anchor carries no document identity. Absolute paths are used directly. Relative paths prefer client roots: one existing match is read, multiple matches return candidates, and zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
    },
    required: ["path", "doc_version"],
    argsSchema: z
      .object({
        heading: z
          .string()
          .min(1, "heading must not be empty (copy the heading text from the outline line, or use section_line)")
          // 与 search query 同尺：for-of 按 Unicode 码位计数并在超限即停；.max 会数 UTF-16 码元。
          .refine(
            (s) => {
              let count = 0;
              for (const c of s) {
                void c;
                if (++count > CONFIG.headingMaxChars) return false;
              }
              return true;
            },
            {
              message: `heading must contain at most ${CONFIG.headingMaxChars} Unicode codepoints; use the outline's truncated display form or section_line for a longer source title`,
            },
          )
          .optional(),
        section_line: z.number().int().min(1, "section_line must be a line number of at least 1").optional(),
        doc_version: z
          .string({
            required_error: `Missing doc_version: pass the real stamp from the previous response, or exactly "${UNVERIFIED_DOC_VERSION}" to read the file now on disk without a version check. Omitting it is rejected`,
          })
          .min(1, "doc_version must not be empty"),
        depth: z.number().int().min(0).max(6).optional(),
        content_offset: z.number().int().min(0).optional(),
        start_from_line: z.number().int().min(1, "start_from_line must be a line number of at least 1").optional(),
        path: z.string().min(1, "path must not be empty"),
      })
      .strict()
      .refine((a) => a.heading !== undefined || a.section_line !== undefined, {
        message:
          "Provide heading and/or section_line: copy the heading text from the outline line, or the start number in its {start-end} trailer",
      }),
    handle: (args, rt, anchor) => handleSection(args as SectionArgs, rt, anchor),
  },
  {
    name: "smart_read_search",
    description:
      "To locate content within a single Markdown document without reading it whole, use this BEFORE reading sections or the full file. Only skip this if the task requires verbatim full-text reading (full translation, proofreading, audit) — read the file directly. Keyword or natural-language query; also accepts a light query syntax: -term excludes, +term requires, title:/body:/tag: limits a term to a region, /pattern/flags switches to regex (see query). Returns hits as `line method: text` ranked by relevance, with each hit's section marked by an anchor (`## title {start-end}`). Overlong hit lines render as focused fragments (one per matched term, ellipsis-gapped, never mid-word cuts). A hit line is itself a valid anchor: pass it as section_line to smart_read_section (same path + this response's doc_version, verbatim; mismatch = that call fails — re-fetch the outline). Hits before the first heading return the preamble area verbatim when drilled into. Use context=N for ±N lines around each hit (max 50); need more, switch to section. Case-insensitive, fully offline, single-document scope (cross-document search not in v1). path anchors the document (re-anchors on every call). Responses carry doc_version for concurrency checks and structure_level (full/paragraphs/none — an informational grade, not a failure). Parameter details are in the schema; guidance arrives in notices and hints. Full contract, including the error envelope and no fuzzy extension for CJK terms: project README §3.",
    properties: {
      query: {
        type: "string",
        maxLength: CONFIG.searchQueryMaxChars,
        description: `Keyword or natural-language query, from 1 to ${CONFIG.searchQueryMaxChars} Unicode codepoints. Matching is case-insensitive by default; set case_sensitive true to require exact case. Query syntax: prefix a term with - to exclude it or + to require it (a query of all + terms returns only lines containing every term); prefix with title:, body: or tag: to match only that region's lines; combine them as -title:term. Escape a literal - + : with a backslash, or wrap a token in double quotes to disable all sigils; a quoted phrase is still split into separate terms, not phrase-matched. http://x is a plain term, not a field. A whole query shaped like /pattern/flags (flags i m s u; g y ignored) switches to regular-expression mode, matched per line, guarded by a best-effort static check (pattern length, nested quantifiers, quantified alternation, non-empty pattern, compile errors) that does not guarantee catching every risky pattern. Queries without these symbols behave exactly as before. An empty result is not an error.`,
      },
      path: {
        type: "string",
        description:
          "Path to the single Markdown document to search. Absolute paths are used directly. Relative paths prefer client roots: one existing match is read, multiple matches return candidates, and zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
      limit: {
        type: "integer",
        description:
          "Maximum hits to return, from 1 to 100; the default is 20 and larger values are capped at 100. total_hits reports all hits in the document, while shown_hits reports those returned. The hit limit and the response byte budget can each truncate output.",
      },
      context: {
        type: "integer",
        description:
          "Number of lines to include before and after each hit, from 0 to 50; the default is 0 and larger values are capped at 50. Use smart_read_section when more surrounding content is needed.",
      },
      case_sensitive: {
        type: "boolean",
        default: false,
        description:
          "Optional boolean, default false. When false or omitted, matching is case-insensitive exactly as before. When true, query terms and hit lines are matched with exact case: a term counts only if the line contains it with the same case. Multi-term exact/partial still applies (all terms present = exact, some = partial). The English spelling-variant fuzzy fallback is disabled in this mode, so zero hits return an empty list, not spelling variants. CJK has no case, so results are identical in both modes. Does not change context, limit, hit-line focusing, the 40 KB budget, or total_hits/shown_hits.",
      },
      rank: {
        type: "string",
        enum: ["bm25", "structure"],
        description:
          'Optional ranking mode, "bm25" (default) or "structure". "bm25" keeps today\'s relevance order exactly. "structure" adds a structural bonus in term mode (hits on title lines, shallower headings and tag lines rank higher) and orders regex-mode hits by section depth then line. Any other value is rejected.',
      },
    },
    required: ["query", "path"],
    argsSchema: z
      .object({
        query: z
          .string()
          .min(1, "query must not be empty")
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
              message: `query must contain at most ${CONFIG.searchQueryMaxChars} Unicode codepoints`,
            },
          )
          // DESIGN 20261118：查询语法/正则护栏在协议层就转 -32602 教学（未读到文档前即拒）
          .superRefine((s, ctx) => {
            const parsed = parseQuerySyntax(s);
            if (!parsed.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error });
          }),
        path: z.string().min(1, "path must not be empty"),
        limit: z.number().int().min(1, "limit must be at least 1").optional(),
        context: z.number().int().min(0, "context must not be negative").optional(),
        // 严格布尔（2026-11-16）：非布尔（如 "true" 字符串、1）走 zod strict → -32602。
        case_sensitive: z.boolean().optional(),
        // 严格枚举（2026-11-18）：非法 rank 值走 zod strict → -32602。
        rank: z.enum(["bm25", "structure"]).optional(),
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
 * 代价：SDK 顺带做的 CallToolResult 出站校验一并跳过——出参是我们自己构造的响应包装，本来就可信。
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
    console.error(`[smart-read] 配置提醒：${w}（${rt.policy.configPath}）`);
  }
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  // 反斜杠静默无响应条止血（2026-10-05）：SDK stdio 层 JSON.parse 失败时该行已从 buffer 消费、
  // 请求 id 未知，物理上回不了 error 响应（shared/stdio.js deserializeMessage → Protocol._onerror 链）。
  // 挂上 onerror 至少把错误打进 stderr 留证，消灭"静默"——只打日志，不改任何响应语义。
  server.onerror = (error) => {
    console.error("[smart-read] 协议层错误（该行无法回响应，多为非法 JSON 请求）:", error);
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
          `Unknown tool: ${name} (this server exposes only ${TOOLS.map((t) => t.name).join(" / ")})`,
        );
      }
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        const kind = rawArgs === null ? "null" : Array.isArray(rawArgs) ? "array" : `primitive ${typeof rawArgs}`;
        throw protocolError(
          ErrorCode.InvalidParams,
          `arguments must be an object of key-value pairs; received ${kind}`,
        );
      }
      const parsed = tool.argsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => {
            // 2026-11-17 用户拍板：search 拒收 doc_version 时补一句教学（无状态、无需版本戳、去掉重试）。
            // 只改这一种组合的文案：仍 strict 拒收、仍 -32602；其它工具与其它未知键的报错照旧。
            const message =
              name === "smart_read_search" && issue.code === "unrecognized_keys" && issue.keys.includes("doc_version")
                ? "doc_version is not accepted by smart_read_search (it is stateless and needs no version stamp); remove doc_version and retry"
                : issue.message;
            return `${issue.path.join(".") || "<root>"}: ${message}`;
          })
          .join("; ");
        throw protocolError(ErrorCode.InvalidParams, `Argument validation failed: ${detail}`);
      }
      const envelope = await tool.handle(parsed.data, rt, anchor);
      return { content: [{ type: "text" as const, text: JSON.stringify(envelope) }] };
    },
  );

  return server;
}
