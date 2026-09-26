/** 信封构造器 + next_actions_hint 生成（设计 §4.1）。 */
import { estimateTokens } from "./tokenEstimator.js";
import { recordMetric } from "./metrics.js";
import type { Envelope, Mode, ToolName } from "./types.js";

export interface EnvelopeInput {
  tool: ToolName;
  sessionId: string;
  documentId?: string;
  mode: Mode;
  modeReason?: string;
  payload: unknown;
  nextActionsHint?: string[];
  notices?: string[];
  /** 仅供裁定 13 的度量钩子，不进信封 */
  truncated?: boolean;
  cacheHit?: boolean;
  /** 裁定 13 补全字段：路径、文档大小、续读游标、解析耗时、呈现形态、评分 */
  path?: string;
  sizeBytes?: number;
  continueOffset?: number;
  parseMs?: number;
  presentation?: string;
  score?: number;
}

/** 纯构造：信封对象本身（无副作用——撞闸回校会构造多个候选信封，只有最终交付的那个该被计量） */
export function buildEnvelope(input: EnvelopeInput): Envelope {
  const text = JSON.stringify(input.payload ?? null);
  const envelope: Envelope = {
    session_id: input.sessionId,
    mode: input.mode,
    // 响应体计量走启发式（设计 §3.2-3）：它只回答"这次响应多大"，不参与任何预算决策，
    // 而预算决策依赖的节级/全文/交付量一律精确 BPE。每个响应全量编码一遍等于把成本税摊给调用方。
    token_estimate: estimateTokens(text),
    payload: input.payload,
  };
  if (input.documentId !== undefined) envelope.document_id = input.documentId;
  if (input.modeReason !== undefined) envelope.mode_reason = input.modeReason;
  if (input.nextActionsHint !== undefined) envelope.next_actions_hint = input.nextActionsHint;
  if (input.notices !== undefined) envelope.notices = input.notices;
  return envelope;
}

/** 遥测记录（裁定 13 旁路）：与构造分家，由 handler 对最终交付的信封调一次——回校的弃用候选不得落账 */
export function recordEnvelopeMetric(input: EnvelopeInput, envelope: Envelope): void {
  recordMetric({
    tool: input.tool,
    session_id: envelope.session_id,
    document_id: envelope.document_id,
    mode: envelope.mode,
    response_tokens: envelope.token_estimate,
    truncated: input.truncated ?? false,
    cache_hit: input.cacheHit ?? false,
    path: input.path,
    size_bytes: input.sizeBytes,
    continue_offset: input.continueOffset,
    parse_ms: input.parseMs,
    presentation: input.presentation,
    score: input.score,
  });
}

export function makeEnvelope(input: EnvelopeInput): Envelope {
  const envelope = buildEnvelope(input);
  recordEnvelopeMetric(input, envelope);
  return envelope;
}

/** hint 串会被 Agent 当工具名直接调用（PRD §3.2），故一律用真名 + JSON 转义的值 */
const q = (v: string): string => JSON.stringify(v);

export function outlineHint(path: string): string {
  return `smart_read_outline(path=${q(path)})`;
}

/**
 * 入口把手是目录那一行（裁定 24）：hint 里的每个值都必须能在目录行上原样抄到，
 * 所以只给行号范围（尾注自带），不再要求调用方去上一次响应里找版本凭证。
 */
export function sectionHint(range: [number, number], depth = 0): string {
  return `smart_read_section(line=${range[0]}, upto=${range[1]}, depth=${depth})`;
}

/** truncated 时的续读示例（PRD §3.2：截断必须含 content_offset 续读示例） */
export function sectionOffsetHint(range: [number, number], offset: number): string {
  return `smart_read_section(line=${range[0]}, upto=${range[1]}, content_offset=${offset})`;
}

/**
 * 大纲截断时的续读示例（PRD §3.2：大纲截断必须含续读示例）。
 * 游标就是源文件行号、从 1 数（裁定 22⑤），与下钻入口同一个坐标系，调用方不必换算。
 */
export function outlineFromLineHint(path: string, fromLine: number): string {
  return `smart_read_outline(path=${q(path)}, outline_from_line=${fromLine})`;
}

/** 折叠可逆是裁定 3 接受误折叠风险的前提，必须把展开路径显式告诉 Agent */
export function unfoldHint(): string {
  return "深层已折叠：取目录里该行尾注 {起-止 …} 的两个行号，用 smart_read_section(line=<起始行>, upto=<结束行>, depth=1) 展开一层，或带 outline_from_line=<下一窗首行的起始行> 续读大纲";
}

/** 还不知道坐标时的用法提示（status 用）：两个值都从目录那一行上抄 */
export function sectionUsageHint(): string {
  return "smart_read_section(heading='<目录那一行的标题原文>', line=<尾注 {起-止} 的起始行>)";
}

export function searchHint(): string {
  return "smart_read_search(query='<关键词或问题>')";
}

/**
 * search 命中后的下钻示例（批 B 裁定 2：命中行号本身就是合法把手）。
 * 行号落在哪一节就被哪一节吸收（裁定 24 证据 A），一次调用同时拿回正文与全局位置。
 */
export function sectionLineHint(line: number): string {
  return `smart_read_section(line=${line})`;
}
export function statusHint(): string {
  return "smart_read_status()";
}

/** outline 首次响应的 hint 必须包含"如何下钻"的示例（PRD §3.2） */
export function outlineHints(sampleRange: [number, number]): string[] {
  return [sectionHint(sampleRange), searchHint(), statusHint()];
}
