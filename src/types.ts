/** 降级等级（PRD §4.1） */
export type Mode = "structured" | "degraded_summary" | "degraded_chunks" | "plain_text";

/** 四个语义化工具名（PRD §3.1；AGENTS.md §2.1 禁止增删） */
export type ToolName =
  | "smart_read_outline"
  | "smart_read_section"
  | "smart_read_search"
  | "smart_read_status";

/** smart_read_outline 入参（PRD §3.1.1） */
export interface OutlineArgs {
  path: string;
  outline_offset?: number;
  session_id?: string;
}

/** smart_read_section 入参（PRD §3.1.2；path 缺省时解析于会话焦点文档，见 §3.1.5） */
export interface SectionArgs {
  section_id: string;
  depth?: number;
  content_offset?: number;
  path?: string;
  session_id?: string;
}

/** smart_read_search 入参（PRD §3.1.3，M4 交付） */
export interface SearchArgs {
  query: string;
  path?: string;
  session_id?: string;
}

/** smart_read_status 入参（PRD §3.1.4） */
export interface StatusArgs {
  session_id?: string;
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
  /** 主题线索：首个根标题纯文本，无标题时取文件名（§3.1.5 失败信封的文档清单要用） */
  title: string;
  mtimeMs: number;
  mode: Mode;
  modeReason?: string;
  source: string;
  /** 全文精确 token 数：解析时算一次进缓存，outline 直接取（设计 §3.2-2） */
  totalTokens: number;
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

/** §3.1.5 规则 3：解析失败时回给 Agent 的会话内文档清单（带 path 重试即可恢复） */
export interface DocListing {
  path: string;
  title: string;
  document_id: string;
}
