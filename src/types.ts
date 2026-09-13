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

/** 内部导航/范围元数据（wire 输出时剥离） */
export interface SectionMeta {
  parentId?: string;
  siblingIds: string[];
  /** 直接内容（不含子节）结束行，1-based inclusive */
  directEndLine: number;
  isChunk?: boolean;
}

/** 带导航元数据的索引节点（children 收窄为 IndexedNode，递归树） */
export interface IndexedNode extends SectionNode {
  meta: SectionMeta;
  children: IndexedNode[];
}

/** 结构质量评分（设计 §5.4A，structureScorer 产出） */
export interface ScoreMetrics {
  /** 标题数 / (总 token / 1000)，raw 值 */
  heading_density: number;
  /** 全文 token / 段落数 */
  avg_paragraph_tokens: number;
  /** 相邻段落 bigram Jaccard 重叠率均值 */
  lexical_cohesion: number;
  /** top10 高频词的段间分布熵（归一） */
  top_term_dispersion: number;
}

export interface StructureScore {
  /** 加权归一 [0,1]，越高结构越好 */
  score: number;
  metrics: ScoreMetrics;
  strategy_hint: string;
}

/** 会话内单文档解析缓存（设计 §4.3；M1 仅 mock 填充部分字段） */
export interface DocState {
  documentId: string;
  absPath: string;
  mtimeMs: number;
  mode: Mode;
  modeReason?: string;
  source: string;
  roots: IndexedNode[];
  /** M2：section_id → 节点索引 */
  index: Map<string, IndexedNode>;
  /** 行号 → 源串偏移表（O(1) 行切片） */
  lineStarts: number[];
  /** 结构质量评分（overview 的 structure_quality，解析时现算随缓存） */
  score?: StructureScore;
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
