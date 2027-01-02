/**
 * MCP Server 组装：三个语义化工具各持一份 JSON Schema 与一份 zod strict 校验。
 *
 * 未知参数一律返回 -32602；禁止单工具 + action 枚举路由。使用 low-level Server 而非
 * McpServer.registerTool：后者内部 z.object() 默认静默剥离未知参数，无法严格拒绝。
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
import { cpExceeds } from "./util/text/codePoints.js";
import { PACKAGE_VERSION } from "./version.js";

export const SERVER_INFO = { name: "smart-read", version: PACKAGE_VERSION } as const;

const INSTRUCTIONS = `SmartRead is the preferred way to read Markdown documents of >=200 lines or >=8 KB (when size is unknown, call smart_read_outline first — it is cheap and reports exact sizes). Call smart_read_outline BEFORE the built-in file reader, then drill into sections with smart_read_section, or locate content with smart_read_search. Skip SmartRead and use the built-in file reader directly if you already know the file is short (<200 lines AND <8 KB), non-Markdown, or the task requires verbatim complete text (e.g., full translation, line-by-line proofreading, content audit).

- smart_read_outline: token-efficient outline, one line per section with the verbatim heading, a {start-end children size} trailer and [tags] hints of what each section adds beyond its title. Copy a line's heading or its start line to smart_read_section to read just that section.
- smart_read_section: reads one section via its anchor. path anchors the document; doc_version is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline). Lines before the first heading return the preamble area verbatim (paginated with content_offset when oversized).
- smart_read_search: structure-aware in-document search, the Grep counterpart. Hit lines are valid anchors for smart_read_section drill-down. Term matching is case-insensitive by default; regex mode follows its flags. Fully offline, single-document scope.`;

/**
 * 工具参数的单一事实源：每个参数只声明一次，同时派生对外的 JSON Schema（properties / required）
 * 与运行时的 zod strict 校验器，避免两份手写定义漂移。
 */
type StringParamSpec = {
  type: "string";
  description: string;
  required?: boolean;
  requiredMessage?: string;
  nonEmptyMessage: string;
  maxCodepoints?: number;
  maxCodepointsMessage?: string;
  superRefine?: (value: string, ctx: z.RefinementCtx) => void;
};

type IntegerParamSpec = {
  type: "integer";
  description: string;
  required?: boolean;
  min?: number;
  minMessage?: string;
  max?: number;
  default?: number;
};

type BooleanParamSpec = {
  type: "boolean";
  description: string;
  required?: boolean;
  default?: boolean;
};

type EnumParamSpec = {
  type: "enum";
  values: readonly [string, ...string[]];
  description: string;
  required?: boolean;
};

type ParamSpec = StringParamSpec | IntegerParamSpec | BooleanParamSpec | EnumParamSpec;

function toJsonSchemaProperty(spec: ParamSpec): Record<string, unknown> {
  if (spec.type === "string") {
    return {
      type: "string",
      ...(spec.maxCodepoints !== undefined ? { maxLength: spec.maxCodepoints } : {}),
      description: spec.description,
    };
  }
  if (spec.type === "integer") {
    return {
      type: "integer",
      ...(spec.min !== undefined ? { minimum: spec.min } : {}),
      ...(spec.max !== undefined ? { maximum: spec.max } : {}),
      ...(spec.default !== undefined ? { default: spec.default } : {}),
      description: spec.description,
    };
  }
  if (spec.type === "boolean") {
    return {
      type: "boolean",
      ...(spec.default !== undefined ? { default: spec.default } : {}),
      description: spec.description,
    };
  }
  return {
    type: "string",
    enum: [...spec.values],
    description: spec.description,
  };
}

function stringParamToZod(spec: StringParamSpec): z.ZodTypeAny {
  let schema: z.ZodTypeAny = z
    .string(spec.requiredMessage ? { required_error: spec.requiredMessage } : undefined)
    .min(1, spec.nonEmptyMessage);
  if (spec.maxCodepoints !== undefined) {
    const limit = spec.maxCodepoints;
    schema = schema.refine((s: string) => !cpExceeds(s, limit), {
      message: spec.maxCodepointsMessage ?? `must contain at most ${limit} Unicode codepoints`,
    });
  }
  if (spec.superRefine) {
    schema = schema.superRefine(spec.superRefine);
  }
  return schema;
}

function integerParamToZod(spec: IntegerParamSpec): z.ZodTypeAny {
  let num = z.number().int();
  if (spec.min !== undefined) num = num.min(spec.min, spec.minMessage);
  if (spec.max !== undefined) num = num.max(spec.max);
  return num;
}

function toZodField(spec: ParamSpec): z.ZodTypeAny {
  const base: z.ZodTypeAny =
    spec.type === "string"
      ? stringParamToZod(spec)
      : spec.type === "integer"
        ? integerParamToZod(spec)
        : spec.type === "boolean"
          ? z.boolean()
          : z.enum(spec.values);
  return spec.required ? base : base.optional();
}

interface ToolDef {
  name: ToolName;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
  argsSchema: z.ZodTypeAny;
  handle: (args: unknown, rt: Runtime, anchor: RootsAnchor) => Promise<unknown>;
}

function defineTool(config: {
  name: ToolName;
  description: string;
  params: Record<string, ParamSpec>;
  refine?: { check: (args: Record<string, unknown>) => boolean; message: string };
  handle: (args: unknown, rt: Runtime, anchor: RootsAnchor) => Promise<unknown>;
}): ToolDef {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, spec] of Object.entries(config.params)) {
    properties[key] = toJsonSchemaProperty(spec);
    if (spec.required) required.push(key);
    shape[key] = toZodField(spec);
  }
  const strictObj = z.object(shape).strict();
  const argsSchema: z.ZodTypeAny = config.refine
    ? strictObj.refine(config.refine.check, { message: config.refine.message })
    : strictObj;
  return {
    name: config.name,
    description: config.description,
    properties,
    required,
    argsSchema,
    handle: config.handle,
  };
}

/** 单源派生的三工具对外契约（JSON Schema 与 zod strict 校验同源生成） */
const TOOLS: ToolDef[] = [
  defineTool({
    name: "smart_read_outline",
    description: `For Markdown (.md/.markdown) files of >=200 lines or >=8 KB (or unknown size), use this BEFORE the built-in file reader. Returns a token-efficient outline: a tiny fraction of the full text for the first window, then drill into only the sections you need via smart_read_section (copy a line's heading or its start line). For locating content without reading, use smart_read_search directly. Skip this and read the file directly if you already know it is short (<200 lines AND <8 KB), non-Markdown, or the task requires verbatim full-text reading (full translation, proofreading, audit). path anchors the document (anchors carry no document identity); doc_version on continuation is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline, never retry with stale coordinates). Responses carry structure_level (full/paragraphs/none — an informational grade, not a failure), continuation cursor when truncated, and doc_version for concurrency checks. Teaching call samples are omitted from next_actions_hint by default; pass include_hints=true to append copyable smart_read_section and smart_read_search examples. Large outlines fold below ${CONFIG.outlineFoldKeepLevels} levels, except that every direct child of a parent whose section child list would be capped remains present at any depth; descendants are decided per parent. Parameter details are in the schema; situational guidance arrives in response notices and hints. Full contract: docs/reference.md#tool-contract.`,
    params: {
      path: {
        type: "string",
        required: true,
        nonEmptyMessage: "path must not be empty",
        description:
          "Path to the target Markdown file (.md/.markdown). Absolute paths are used directly. Relative paths prefer client roots: exactly one existing match is read; multiple matches return candidates; zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
      outline_from_line: {
        type: "integer",
        min: 1,
        description:
          "One-based source line that starts an outline continuation. When structure.truncated=true, pass structure.next_outline_from_line verbatim together with doc_version.",
      },
      doc_version: {
        type: "string",
        nonEmptyMessage: "doc_version must not be empty",
        description:
          "CAS version stamp returned by a previous response. Required with outline_from_line; pass it verbatim. A mismatch invalidates the cursor and fails the call — restart from the first outline window.",
      },
      frontmatter_raw: {
        type: "boolean",
        default: false,
        description: `Optional boolean, default false. When false, payload.frontmatter omits raw (only fields are returned) and raw_omitted_chars equals the full frontmatter length, saving the fixed per-outline cost. Set true to also return the verbatim frontmatter raw text, still capped at ${CONFIG.frontmatterRawCharLimit} characters; raw_omitted_chars then reports the characters not delivered (0 when under the cap). Scalar fields are always returned, with each value capped at ${CONFIG.frontmatterFieldValueMaxChars} code points (annotated with omitted code points), keys capped at ${CONFIG.frontmatterFieldKeyMaxChars} code points, and the whole fields object capped at ${CONFIG.frontmatterFieldsMaxBytes} UTF-8 bytes; fields_omitted_chars and fields_omitted_count report any trimming. Documents without frontmatter leave payload.frontmatter undefined either way.`,
      },
      include_hints: {
        type: "boolean",
        default: false,
        description:
          "Optional boolean, default false. When false (default), next_actions_hint omits the fixed teaching samples (a smart_read_section drill-down sample and a smart_read_search sample, plus the search sample when the outline window has no entries); functional hints are always kept (continuation cursor when truncated, frontmatter retrieval, and fold expansion), and next_actions_hint is omitted entirely when no hint remains. Set true to also append the copyable teaching samples verbatim.",
      },
    },
    refine: {
      check: (a) => a.outline_from_line === undefined || a.doc_version !== undefined,
      message:
        "Missing doc_version: it is required when outline_from_line continues an outline; pass back the doc_version returned in the previous window verbatim",
    },
    handle: (args, rt, anchor) => handleOutline(args as OutlineArgs, rt, anchor),
  }),
  defineTool({
    name: "smart_read_section",
    description: `When you have an anchor from smart_read_outline or smart_read_search (a heading text or a line number) — or already know the heading — use this to read just that section, not the whole file. Skip this and read the file directly if you already know it is short (<200 lines AND <8 KB), non-Markdown, or the task requires verbatim full-text reading (full translation, proofreading, audit). path anchors the document (anchors carry no document identity); doc_version is the CAS stamp from the previous response (verbatim; mismatch = call fails — re-fetch the outline). Locate by heading (verbatim from the outline line) and/or section_line (the trailer's start number); with both, heading locates and the line cross-checks. A pre-heading line reads the preamble area verbatim (paginated with content_offset when oversized; not a section: section_path is null). depth=0 reads direct content; higher values include subsections within budget. Truncation uses content_offset. Children are a document-order prefix capped at ${CONFIG.sectionChildrenMaxCount} entries, ${CONFIG.sectionChildrenMaxCodepoints} codepoints, or ${CONFIG.sectionChildrenMaxBytes} UTF-8 bytes; children_truncated and children_outline_from_line give outline recovery. Responses include breadcrumb anchors, direct_bytes/subtree_bytes, and hints. Details in schema/notices; full contract: docs/reference.md#tool-contract.`,
    params: {
      heading: {
        type: "string",
        nonEmptyMessage: "heading must not be empty (copy the heading text from the outline line, or use section_line)",
        maxCodepoints: CONFIG.headingMaxChars,
        maxCodepointsMessage: `heading must contain at most ${CONFIG.headingMaxChars} Unicode codepoints; use the outline's truncated display form or section_line for a longer source title`,
        description: `Heading text copied from an outline line, with or without its ATX # prefix. Exact text wins before looser matching. A shorter prefix may locate a truncated display title; if only trailer-stripped forms match, retry the same matching levels. Ambiguous matches return candidates instead of guessing. Outline titles truncate at 2000 codepoints and section title metadata at 200; these visible forms remain valid anchors. heading accepts at most ${CONFIG.headingMaxChars} Unicode codepoints; for a longer source title, use the outline's truncated display form or section_line. Provide heading and/or section_line; with both, heading locates and section_line cross-checks.`,
      },
      section_line: {
        type: "integer",
        min: 1,
        minMessage: "section_line must be a line number of at least 1",
        description:
          "One-based source line used to locate the section. For an outline anchor, use the start number in its {start-end ...} trailer. A search hit line is also valid. Provide heading and/or section_line; with both, section_line must be the section start and serves as a cross-check. Lines before the first heading select the preamble area.",
      },
      doc_version: {
        type: "string",
        required: true,
        requiredMessage: `Missing doc_version: pass the real stamp from the previous response, or exactly "${UNVERIFIED_DOC_VERSION}" to read the file now on disk without a version check. Omitting it is rejected`,
        nonEmptyMessage: "doc_version must not be empty",
        description: `Required. Pass the previous response's real doc_version verbatim, or exactly "${UNVERIFIED_DOC_VERSION}" to skip the check and read the file now on disk. The response returns the real stamp, not "${UNVERIFIED_DOC_VERSION}"; pass that stamp back next time. Any other string fails the call. Omitting the field is still rejected.`,
      },
      depth: {
        type: "integer",
        min: 0,
        max: 6,
        default: 0,
        description: `Subsection expansion depth from 0 to 6; the default is 0. 0 returns only the section's direct content; 1 includes one subsection level; higher values recurse further. Body budget: depth=0 delivers at most ${CONFIG.sectionByteBudgetMaxCodepoints} codepoints / ${CONFIG.sectionByteBudget} bytes of direct content in one call; depth>=1 caps total expanded content at ${CONFIG.depthByteBudgetMaxCodepoints} codepoints / ${CONFIG.depthByteBudget} bytes; whichever cap is hit first truncates. Exceeding the budget truncates in document order and returns next_content_offset to resume. Omitted subsections are marked in children with omitted=true. The children navigation prefix has independent ${CONFIG.sectionChildrenMaxCount}-entry, ${CONFIG.sectionChildrenMaxCodepoints}-codepoint, and ${CONFIG.sectionChildrenMaxBytes}-byte caps; follow children_outline_from_line to smart_read_outline when children_truncated=true.`,
      },
      content_offset: {
        type: "integer",
        min: 0,
        description:
          "Continuation offset within the section content. When truncated=true, pass next_content_offset verbatim to resume. If both content_offset and start_from_line are provided, content_offset wins.",
      },
      start_from_line: {
        type: "integer",
        min: 1,
        minMessage: "start_from_line must be a line number of at least 1",
        description:
          "One-based source line for entering an oversized section midstream. Delivery starts at that line's paragraph; earlier direct content is omitted and reported in notices. A line inside a subsection returns that subsection's anchor in notices. A line outside the section fails. content_offset takes precedence when both are provided.",
      },
      path: {
        type: "string",
        required: true,
        nonEmptyMessage: "path must not be empty",
        description:
          "Path to the target Markdown file. It identifies the document because an outline or search anchor carries no document identity. Absolute paths are used directly. Relative paths prefer client roots: one existing match is read, multiple matches return candidates, and zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
    },
    refine: {
      check: (a) => a.heading !== undefined || a.section_line !== undefined,
      message:
        "Provide heading and/or section_line: copy the heading text from the outline line, or the start number in its {start-end} trailer",
    },
    handle: (args, rt, anchor) => handleSection(args as SectionArgs, rt, anchor),
  }),
  defineTool({
    name: "smart_read_search",
    description: `To locate content within a single Markdown document (>=200 lines or >=8 KB, or unknown size) without reading it whole, use this BEFORE reading sections or the full file. Skip this and read the file directly if you already know it is short (<200 lines AND <8 KB), non-Markdown, or the task requires verbatim full-text reading (full translation, proofreading, audit). Keyword or natural-language query; light syntax: -term excludes, +term requires, title:/body:/tag: limits a region, /pattern/flags switches to regex (see query). Returns \`line method: text\` hits ranked by relevance, grouped under section anchors (\`## title {start-end}\`). Overlong lines render as focused fragments (ellipsis-gapped, never mid-word cuts). A hit line is itself a valid anchor: pass it as section_line to smart_read_section (same path + this response's doc_version, verbatim; mismatch = that call fails — re-fetch the outline). Pre-heading hits drill into the preamble verbatim. Use context=N for ±N lines (max ${CONFIG.searchMaxContext}). Term matching is case-insensitive by default; regex mode follows its flags. Fully offline, single-document scope (cross-document search not in v1). path anchors the document. Responses carry doc_version and structure_level (full/paragraphs/none — informational, not a failure). Details in schema/notices; full contract: docs/reference.md#tool-contract.`,
    params: {
      query: {
        type: "string",
        required: true,
        nonEmptyMessage: "query must not be empty",
        maxCodepoints: CONFIG.searchQueryMaxChars,
        maxCodepointsMessage: `query must contain at most ${CONFIG.searchQueryMaxChars} Unicode codepoints`,
        superRefine: (s, ctx) => {
          const parsed = parseQuerySyntax(s);
          if (!parsed.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error });
        },
        description: `Keyword or natural-language query, from 1 to ${CONFIG.searchQueryMaxChars} Unicode codepoints. Term matching is case-insensitive by default; set case_sensitive true to require exact case. Regex mode ignores case_sensitive and follows its own flags. Query syntax: prefix a term with - to exclude it or + to require it (a query of all + terms returns only lines containing every term); prefix with title:, body: or tag: to match only that region's lines; combine them as -title:term. Escape a literal - + : with a backslash, or wrap a token in double quotes to disable all sigils; a quoted phrase is still split into separate terms, not phrase-matched. http://x is a plain term, not a field. A whole query shaped like /pattern/flags (flags i m s u; g y ignored) switches to regular-expression mode, matched per line, guarded by a best-effort static check (pattern length, nested quantifiers, quantified alternation, non-empty pattern, compile errors) that does not guarantee catching every risky pattern. Queries without these symbols behave exactly as before. An empty result is not an error.`,
      },
      path: {
        type: "string",
        required: true,
        nonEmptyMessage: "path must not be empty",
        description:
          "Path to the single Markdown document to search. Absolute paths are used directly. Relative paths prefer client roots: one existing match is read, multiple matches return candidates, and zero matches report the roots and that the file was not found. Without roots support or with an empty roots list, resolution falls back to the server cwd and is reported in notices.",
      },
      limit: {
        type: "integer",
        min: 1,
        minMessage: "limit must be at least 1",
        description: `Maximum hits to return, from 1 to ${CONFIG.searchMaxHits}; the default is ${CONFIG.searchDefaultLimit} and larger values are capped at ${CONFIG.searchMaxHits}. total_hits reports all hits in the document, while shown_hits reports those returned. The hit limit and the response byte budget can each truncate output.`,
      },
      context: {
        type: "integer",
        min: 0,
        minMessage: "context must not be negative",
        description: `Number of lines to include before and after each hit, from 0 to ${CONFIG.searchMaxContext}; the default is 0 and larger values are capped at ${CONFIG.searchMaxContext}. Use smart_read_section when more surrounding content is needed.`,
      },
      case_sensitive: {
        type: "boolean",
        default: false,
        description:
          "Optional boolean, default false. Applies to term matching only (regex mode follows the pattern flags). When false or omitted, matching is case-insensitive. When true, query terms and hit lines are matched with exact case: a term counts only if the line contains it with the same case. Multi-term exact/partial still applies (all terms present = exact, some = partial). The English spelling-variant fuzzy fallback is disabled in this mode, so zero hits return an empty list, not spelling variants. CJK has no case, so results are identical in both modes. Does not change context, limit, hit-line focusing, the 40 KB budget, or total_hits/shown_hits.",
      },
      rank: {
        type: "enum",
        values: ["bm25", "structure"],
        description:
          'Optional ranking mode, "bm25" (default) or "structure". "bm25" keeps today\'s relevance order exactly. "structure" adds a structural bonus in term mode (hits on title lines, shallower headings and tag lines rank higher) and orders regex-mode hits by section depth then line. Any other value is rejected.',
      },
    },
    handle: (args, rt, anchor) => handleSearch(args as SearchArgs, rt, anchor),
  }),
];

/**
 * SDK 的 `Server.setRequestHandler` 对 tools/call 会先用 `CallToolRequestSchema` 校验并抛出
 * `McpError(InvalidParams, ...)`——这会在客户端拼出双层 `MCP error -32602:` 前缀，且返回原始 ZodError。
 * 这里经基类 Protocol.setRequestHandler 注册宽松 schema，把 arguments 形态校验收进 handler，
 * 保证单前缀与面向 LLM 的友好教学提示。代价是跳过 SDK 对 CallToolResult 的出站校验（出参由本模块构造）。
 */
const LooseCallToolRequestSchema = z
  .object({
    method: z.literal("tools/call"),
    params: z.object({ name: z.string(), arguments: z.unknown().optional() }).passthrough(),
  })
  .passthrough();

/**
 * 协议错误：使用带 `code` 属性的普通 Error 而非 McpError——McpError 构造时会把
 * `MCP error <code>: ` 前缀写入 message，客户端再加一次会造成重复前缀；协议层取码只看 `error.code`。
 */
function protocolError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createSmartReadServer(rt: Runtime = new Runtime()): Server {
  // 遥测默认关闭，由用户配置显式开启；sink 随 Runtime 实例初始化，写失败静默。
  // 便利字段形态错误的回退提醒在启动时输出到 stderr（stdio 服务唯一合法诊断通道）。
  for (const w of rt.policy.warnings) {
    console.error(`[smart-read] Config warning: ${w} (${rt.policy.configPath})`);
  }
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  // SDK stdio 层 JSON.parse 失败时该行已消费且请求 id 未知，物理上无法返回 JSON-RPC 错误；
  // 挂上 onerror 将异常记录到 stderr，避免静默丢请求，同时不改变响应语义。
  server.onerror = (error) => {
    console.error("[smart-read] Protocol error (unable to reply; likely malformed JSON request):", error);
  };

  // 相对路径锚定客户端 roots 项目根；懒加载，首次收到相对路径时才发 roots/list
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
            // search 拒收 doc_version 时补充明确教学文案，仍保持 strict 拒收与 -32602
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
