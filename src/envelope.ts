/** 信封构造器 + next_actions_hint 生成（设计 §4.1）。 */
import { estimateTokens } from "./tokenEstimator.js";
import type { Envelope, Mode } from "./types.js";

export interface EnvelopeInput {
  sessionId: string;
  documentId?: string;
  mode: Mode;
  modeReason?: string;
  payload: unknown;
  nextActionsHint?: string[];
  notices?: string[];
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
  return envelope;
}

export function readSectionHint(sectionId: string, depth = 0): string {
  return `read_section(section_id='${sectionId}', depth=${depth})`;
}

/** truncated 时的续读示例（PRD §3.2：截断必须含 content_offset 续读示例） */
export function readSectionOffsetHint(sectionId: string, offset: number): string {
  return `read_section(section_id='${sectionId}', content_offset=${offset})`;
}

export function searchHint(): string {
  return "search(query='<关键词或问题>')";
}

export function statusHint(): string {
  return "status()";
}

/** overview 首次响应的 hint 必须包含"如何用 section_id 下钻"的示例（PRD §3.2） */
export function overviewHints(sampleSectionId: string): string[] {
  return [readSectionHint(sampleSectionId), searchHint(), statusHint()];
}
