/** 降级等级（PRD §4.1） */
export type Mode = "structured" | "degraded_summary" | "degraded_chunks" | "plain_text";

export type Action = "overview" | "read_section" | "search" | "status";

/** smart_read 入参（zod strict 校验后的产物） */
export interface SmartReadArgs {
  path: string;
  action?: Action;
  section_id?: string;
  depth?: number;
  query?: string;
  session_id?: string;
  content_offset?: number;
}

/** 公共响应信封（PRD §3.2） */
export interface Envelope {
  session_id: string;
  document_id?: string;
  mode: Mode;
  mode_reason?: string;
  token_estimate: number;
  payload: unknown;
  next_actions_hint?: string[];
  notices?: string[];
}

/** 大纲树节点（M2 由 sectionIndexer 填充，M1 mock 使用） */
export interface SectionNode {
  id: string;
  title: string;
  level: number;
  lineRange: [number, number];
  tokenEstimate: number;
  preview: string;
  children: SectionNode[];
}

/** 会话内单文档解析缓存（设计 §4.3；M1 仅 mock 填充部分字段） */
export interface DocState {
  documentId: string;
  absPath: string;
  mtimeMs: number;
  mode: Mode;
  source: string;
  roots: SectionNode[];
  /** M2：section_id → 节点索引 */
  index: Map<string, SectionNode>;
  readHistory: string[];
  currentFocus?: string;
  lastAccess: number;
}

/** status 响应中单文档摘要（PRD §4.2） */
export interface DocSummary {
  document_id: string;
  path: string;
  mode: Mode;
  read_history: string[];
  current_focus?: string;
}
