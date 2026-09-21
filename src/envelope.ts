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
}

export function makeEnvelope(input: EnvelopeInput): Envelope {
  const envelope: Envelope = {
    session_id: input.sessionId,
    mode: input.mode,
    token_estimate: estimateTokens(JSON.stringify(input.payload ?? null)),
    payload: input.payload,
  };
  if (input.documentId !== undefined) envelope.document_id = input.documentId;
  if (input.modeReason !== undefined) envelope.mode_reason = input.modeReason;
  if (input.nextActionsHint !== undefined) envelope.next_actions_hint = input.nextActionsHint;
  if (input.notices !== undefined) envelope.notices = input.notices;
  recordMetric({
    tool: input.tool,
    session_id: envelope.session_id,
    document_id: envelope.document_id,
    mode: envelope.mode,
    response_tokens: envelope.token_estimate,
    truncated: input.truncated ?? false,
    cache_hit: input.cacheHit ?? false,
  });
  return envelope;
}

/** hint 串会被 Agent 当工具名直接调用（PRD §3.2），故一律用真名 + JSON 转义的值 */
const q = (v: string): string => JSON.stringify(v);

export function outlineHint(path: string): string {
  return `smart_read_outline(path=${q(path)})`;
}

export function sectionHint(sectionId: string, depth = 0): string {
  return `smart_read_section(section_id=${q(sectionId)}, depth=${depth})`;
}

/** truncated 时的续读示例（PRD §3.2：截断必须含 content_offset 续读示例） */
export function sectionOffsetHint(sectionId: string, offset: number): string {
  return `smart_read_section(section_id=${q(sectionId)}, content_offset=${offset})`;
}

export function searchHint(): string {
  return "smart_read_search(query='<关键词或问题>')";
}

export function statusHint(): string {
  return "smart_read_status()";
}

/** outline 首次响应的 hint 必须包含"如何用 section_id 下钻"的示例（PRD §3.2） */
export function outlineHints(sampleSectionId: string): string[] {
  return [sectionHint(sampleSectionId), searchHint(), statusHint()];
}
