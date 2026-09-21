/** 信封构造器 + next_actions_hint 生成（设计 §4.1）。 */
import { estimateHeuristic } from "./tokenEstimator.js";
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
  const text = JSON.stringify(input.payload ?? null);
  const envelope: Envelope = {
    session_id: input.sessionId,
    mode: input.mode,
    // 响应体计量走启发式（设计 §3.2-3）：它只回答"这次响应多大"，不参与任何预算决策，
    // 而预算决策依赖的节级/全文/交付量一律精确 BPE。每个响应全量编码一遍等于把成本税摊给调用方。
    token_estimate: estimateHeuristic(text),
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

/** 大纲截断时的续读示例（PRD §3.2：大纲截断必须含 outline_offset 续读示例） */
export function outlineOffsetHint(path: string, offset: number): string {
  return `smart_read_outline(path=${q(path)}, outline_offset=${offset})`;
}

/** 折叠可逆是裁定 3 接受误折叠风险的前提，必须把展开路径显式告诉 Agent */
export function unfoldHint(): string {
  return "深层已折叠：用 smart_read_section(section_id='<折叠节>', depth=1) 展开，或带 outline_offset 续读大纲";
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
