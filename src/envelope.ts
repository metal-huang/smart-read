/** 响应包装构造器 + next_actions_hint 生成。 */
import { recordMetric, type MetricsSink } from "./metrics.js";
import { displayPath } from "./util/path/displayPath.js";
import type { Envelope, StructureLevel, ToolName } from "./types.js";

export { displayPath } from "./util/path/displayPath.js";

interface EnvelopeBaseInput {
  tool: ToolName;
  /** 结构化提取程度：成功与失败响应均按实况填写 */
  structureLevel: StructureLevel;
  /** 档位成因：只在档位非 `full` 时出现 */
  structureLevelReason?: string;
  nextActionsHint?: string[];
  notices?: string[];
  /** 仅供遥测钩子，不进响应包装 */
  truncated?: boolean;
  cacheHit?: boolean;
  /** 遥测附加字段：路径、文档大小、续读游标、解析耗时、呈现形态、评分 */
  path?: string;
  sizeBytes?: number;
  /** 续读游标（遥测字段 continue_cursor）：section 是字符偏移、outline 是行号；无续读缺省 */
  continueCursor?: number;
  parseMs?: number;
  presentation?: string;
  score?: number;
}

/** 判别联合：成功响应必带 docVersion 且不带 error；业务失败响应必带 error、docVersion 按读到文档与否可选、payload 只能为 null 或回声对象 */
export type EnvelopeInput =
  | (EnvelopeBaseInput & { docVersion: string; error?: undefined; payload: unknown })
  | (EnvelopeBaseInput & { docVersion?: string; error: string; payload: null | { requested?: string } });

/** 纯构造：响应包装对象本身（无副作用——撞闸回校会构造多个候选响应包装，只有最终交付的那个该被计量） */
export function buildEnvelope(input: EnvelopeInput): Envelope {
  const text = JSON.stringify(input.payload ?? null);
  const envelope: Envelope = {
    structure_level: input.structureLevel,
    // 只量 payload JSON 的 UTF-8 字节，不含响应包装其余字段；40 KB 闸仍量整份响应
    payload_bytes: Buffer.byteLength(text, "utf8"),
    payload: input.payload,
  };
  if (input.docVersion !== undefined) envelope.doc_version = input.docVersion;
  if (input.structureLevelReason !== undefined) envelope.structure_level_reason = input.structureLevelReason;
  if (input.error !== undefined) envelope.error = input.error;
  if (input.nextActionsHint !== undefined) envelope.next_actions_hint = input.nextActionsHint;
  if (input.notices !== undefined) envelope.notices = input.notices;
  return envelope;
}

/**
 * 遥测记录旁路：与构造分家，由 handler 对最终交付的响应包装调一次，避免回校弃用候选落账。
 * sink 必传：遥测归属发起请求的 Runtime 实例，防止漏传与关态混淆。
 */
export function recordEnvelopeMetric(input: EnvelopeInput, envelope: Envelope, sink: MetricsSink): void {
  recordMetric(sink, {
    tool: input.tool,
    doc_version: envelope.doc_version,
    structure_level: envelope.structure_level,
    response_bytes: envelope.payload_bytes,
    truncated: input.truncated ?? false,
    cache_hit: input.cacheHit ?? false,
    path: input.path,
    size_bytes: input.sizeBytes,
    continue_cursor: input.continueCursor,
    parse_ms: input.parseMs,
    presentation: input.presentation,
    score: input.score,
  });
}

export function makeEnvelope(input: EnvelopeInput, sink: MetricsSink): Envelope {
  const envelope = buildEnvelope(input);
  recordEnvelopeMetric(input, envelope, sink);
  return envelope;
}

/** hint 串会被 Agent 当工具名直接调用，一律用真名 + JSON 转义的值 */
const q = (v: string): string => JSON.stringify(v);

/** hint 与响应包装文案里印路径一律先过 displayPath；doc_version 等不含反斜杠，直接走 q() */
const qPath = (p: string): string => q(displayPath(p));

/** 凡指向具体文档的 section / outline 续读建议调用均印上 doc_version 用于并发校验 */
const stamp = (docVersion: string | undefined): string =>
  docVersion === undefined ? "" : `, doc_version=${q(docVersion)}`;

export function outlineHint(path: string): string {
  return `smart_read_outline(path=${qPath(path)})`;
}

/** frontmatter 原文按需补取提示 */
export function frontmatterRawHint(path: string): string {
  return `To receive the frontmatter raw text, call smart_read_outline(path=${qPath(path)}, frontmatter_raw=true)`;
}

/**
 * frontmatter 原文超 4000 字符被截断时的补取指引：
 * 此时再传 frontmatter_raw=true 仍会截断，改指按行号直读文头零散行（含 frontmatter 区域）。
 */
export function frontmatterTruncatedHint(path: string, docVersion: string): string {
  return `The frontmatter raw text exceeds the 4000-character cap and was truncated at a line boundary. To read the rest, read the preamble verbatim with smart_read_section(section_line=1, path=${qPath(path)}${stamp(docVersion)}) — the frontmatter block is not a section.`;
}

/**
 * 按起始行下钻的建议调用：只印 `section_line`、`depth`、`path`、`doc_version`（结束行仅用于目录尾注导航，非入参）。
 * docVersion 为类型层必填，防止生成缺戳的无效提示。
 */
export function sectionHint(path: string, range: [number, number], depth: number, docVersion: string): string {
  return `smart_read_section(section_line=${range[0]}, depth=${depth}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** 正文截断时的 content_offset 续读示例 */
export function sectionOffsetHint(path: string, range: [number, number], offset: number, docVersion: string): string {
  return `smart_read_section(section_line=${range[0]}, content_offset=${offset}, path=${qPath(path)}${stamp(docVersion)})`;
}

/**
 * 大纲截断时的续读示例：游标为 1-based 源文件行号，与下钻入口同一坐标系。
 * docVersion 必填以匹配 schema 校验规则。
 */
export function outlineFromLineHint(path: string, fromLine: number, docVersion: string): string {
  return `smart_read_outline(path=${qPath(path)}, outline_from_line=${fromLine}${stamp(docVersion)})`;
}

/** 折叠骨架的可逆展开提示，两条建议均附带 doc_version 戳 */
export function unfoldHint(path: string, docVersion: string): string {
  return `To expand folded deep subsections, copy the target outline row's start line: smart_read_section(section_line=<start_line>, depth=1, path=${qPath(path)}${stamp(docVersion)}) expands one level. Alternatively, continue the outline with outline_from_line=<next_window_first_start_line>${stamp(docVersion)}`;
}

export function searchHint(path: string): string {
  return `smart_read_search(query='<keywords_or_question>', path=${qPath(path)})`;
}

/** 查无响应包装里的重试示例：引导从 error 字段抄取可复制的 section_line 坐标 */
export function sectionRetryHint(path: string, docVersion?: string): string {
  return `smart_read_section(section_line=<copyable_coordinate_from_error>, path=${qPath(path)}${stamp(docVersion)})`;
}

/** search 命中后的下钻示例：任意命中行号均可直接作为 section_line 定位所属节 */
export function sectionLineHint(path: string, line: number, docVersion: string): string {
  return `smart_read_section(section_line=${line}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** 超长节中点入场示例：search 命中的属主节超单跳预算时直接引导使用 start_from_line */
export function sectionStartHint(path: string, line: number, docVersion: string): string {
  return `smart_read_section(section_line=${line}, start_from_line=${line}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** outline 首次响应的下钻与搜索教学示例 */
export function outlineHints(path: string, sampleRange: [number, number], docVersion: string): string[] {
  return [sectionHint(path, sampleRange, 0, docVersion), searchHint(path)];
}
