import type { SearchIndex } from "./search/searchIndex.js";

/** 降级等级（PRD §4.1） */
export type Mode = "structured" | "degraded_summary" | "plain_text";
/** 四个语义化工具名（PRD §3.1；AGENTS.md §2.1 禁止增删） */
export type ToolName = "smart_read_outline" | "smart_read_section" | "smart_read_search" | "smart_read_status";

/** smart_read_outline 入参（PRD §3.1.1） */
export interface OutlineArgs {
  path: string;
  /**
   * 续读游标（裁定 22⑤）：**就是源文件行号、从 1 数**，语义为"从这一行开始给目录"。
   * 取消"序位"这个概念后，下钻入口与翻页游标是同一个坐标系，调用方不必在两数之间换算。
   */
  outline_from_line?: number;
  session_id?: string;
}

/** smart_read_section 入参（PRD §3.1.2；path 缺省时解析于会话焦点文档，见 §3.1.5） */
export interface SectionArgs {
  /**
   * 入口把手之一（裁定 24）：目录那一行的标题文本，原样抄。按前缀匹配——
   * 超长标题在大纲里是被截断显示的，抄到前缀就够。与 `line` 至少给一个。
   */
  heading?: string;
  /**
   * 入口把手之二（裁定 24）：大纲那一行尾注里的起始行。行号是源文件里真实印出的坐标，
   * 不是数组下标；落在哪一节就取哪一节（多层嵌套时取最深的一节）。
   * 与 `heading` 同时给出时**以标题定位、行号当核对**，对不上按漂移报新坐标。
   */
  line?: number;
  /** 可选自证：同一行尾注里的结束行号，与当前版本不符即按漂移处理 */
  upto?: number;
  /**
   * 不再是入口凭证（裁定 24）：所有响应仍回带它作交叉引用；显式带上时服务端照旧比对，
   * 对不上按漂移报新坐标（不判失败）。
   */
  document_id?: string;
  depth?: number;
  content_offset?: number;
  path?: string;
  session_id?: string;
}

/** smart_read_search 入参（PRD §3.1.3，M4 交付） */
export interface SearchArgs {
  query: string;
  path?: string;
  /** 最大返回条数（裁定 1：默认与上限都是 100，超出按 100 计；与 40 KB 字节闸先到先停） */
  limit?: number;
  /** 每条命中前后各带 N 行上下文（裁定 2：grep 的 :/- 惯例，默认 0 只给命中行） */
  context?: number;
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
  /** 正文首行整句（裁定 21 追加行的取材，索引期不截断，截 40 字在渲染处） */
  preview: string;
  /** `preview` 那句在源文件里的行号：追加行末尾的 `{N}` 用它，与整节 lineRange 各管各的 */
  previewLine: number;
  children: SectionNode[];
}

/** 内部导航/范围元数据（wire 输出时剥离） */
export interface SectionMeta {
  parentId?: string;
  /**
   * 同级邻位（文档序）：前一个 / 后一个 + 同级总数（不含自身）。
   * 全量 siblings 已按 M2.5 §7.1 E 裁定移除——实测 299 条兄弟让 13 字符正文花掉 2158 token。
   */
  prevSiblingId?: string;
  nextSiblingId?: string;
  siblingsTotal: number;
  /** 直接内容（不含子节）结束行，1-based inclusive */
  directEndLine: number;
  isChunk?: boolean;
}

/** 带导航元数据的索引节点（children 收窄为 IndexedNode，递归树） */
export interface IndexedNode extends SectionNode {
  meta: SectionMeta;
  children: IndexedNode[];
}

/**
 * 大纲条目的对外形态（PRD §3.3）。层级由 `level` 显式表达、序列扁平，
 * 这样"各窗拼接 = 完整呈现序列"才是平凡事实（设计 M2.5 §4.2）。
 */
export interface OutlineEntry {
  section_id: string;
  title: string;
  level: number;
  line_range: [number, number];
  token_estimate: number;
  /** 正文首行：开关关 / 有子节 / compact 瘦身时为空前哨；渲染时按字符上限截断 */
  summary_preview: string;
  /** `summary_preview` 那句自己的行号（裁定 21 补④：追加行末尾报它，不报整节范围） */
  preview_line: number;
  children_count: number;
  /** 本节高频词 tags（批 B 裁定 4）：top 5、每个 ≤20 码位、按词频降序；渲染在尾注后 `[a, b]` */
  tags: string[];
}

export interface Presentation {
  /** tree = 满配且未丢条目；compact = 导航成本压过正文、条目瘦身呈现；flattened = 有折叠或降级平铺 */
  form: "tree" | "compact" | "flattened";
  /** 折叠线（嵌套深度，根为 1）：深度大于它的条目不进序列；null = 未折叠 */
  folded_below_level: number | null;
  /**
   * 条目载体：markdown = 大纲目录行文本（裁定 20，大纲唯一载体）；
   * rows = CSV 行式文本（表头行在首）、json = 对象数组——两者留给列表类负载（裁定 12④，将来的 search 结果）
   */
  encoding: "markdown" | "rows" | "json";
}

/** renderOutline 的产物：折叠后的呈现序列（派生数据，随 DocState 缓存） */
export interface RenderedOutline {
  entries: OutlineEntry[];
  /** 未折叠时的条目总数（= 全文节数），供 form 与实际形态一致性断言 */
  totalEntries: number;
  presentation: Presentation;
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

/**
 * 解析产物（进程级共享，设计 §10 裁定 2）：按 absPath + mtime + size 键控，跨会话复用。
 * 会话只持有阅读轨迹，不复制这些数据。
 */
export interface ParsedDoc {
  documentId: string;
  absPath: string;
  mtimeMs: number;
  /** 磁盘字节数（来自 stat，与 source.length 的字符数不同源）：file_meta.size_bytes 用它 */
  sizeBytes: number;
  /** 主题线索：首个根标题原文行去井号，无标题时取文件名（§3.1.5 失败信封的文档清单要用） */
  title: string;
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
  /** 文档头顶层标量键值（设计 §6.1）；无文档头时为 undefined */
  frontmatter?: Record<string, string>;
  /** 文档头整段原文（设计 §6.1，2026-09-22 裁定）；出口处按字符上限截断后放进顶层 `frontmatter.raw`，切掉的数量报 `raw_omitted_chars`（裁定 19） */
  frontmatterRaw?: string;
  /**
   * 折叠后的呈现序列（派生数据：随文档版本失效重建）。
   * 缓存它，翻页请求才是 O(窗) 而非每次重走整棵树——大纲成本口径见设计 §4.2-6（启发式，不付 BPE）
   */
  outline: RenderedOutline;
  /**
   * M4 批 B：search 的按节索引（派生数据，随文档版本缓存重建）。
   * 大纲 tags 与命中打分共用这一份（裁定 4"一次建好两边用"）；构建成本计入解析耗时。
   */
  search: SearchIndex;
  /** 内存记账权重（字节）：解析缓存的独立字节闸按它淘汰（裁定 2②） */
  weightBytes: number;
  /** 缓存簿记：最后一次被访问的时刻，空闲 TTL 与 LRU 都由它驱动（一个条目 ≡ 一份产物） */
  lastAccess: number;
}

/**
 * 可抄把手（2026-09-27 裁定 25）：breadcrumb / status 已读记录与焦点的位置回带一律用它，
 * 不再是 section_id——拿着 id 无法调 section（入参要 heading/line），"还能去哪"必须有"怎么去"。
 * `line`/`upto` 就是该节行号区间（与目录行尾注 {起-止} 同源）；`title` 是纯标题文本
 * （不带 ATX 井号，与 section_path 段同形态；降级段落组用其假名「（段落组 N）」）。
 */
export interface SectionHandle {
  line: number;
  upto: number;
  title: string;
}

/** 会话内的文档条目：只有轨迹与焦点，解析产物指向共享 ParsedDoc（裁定 2 的"会话只保留阅读轨迹"） */
export interface DocState {
  documentId: string;
  parsed: ParsedDoc;
  readHistory: SectionHandle[];
  /** 轨迹是否因长度上限被截过（F5）：status 标注，免得 Agent 以为"已读清单"是完整的 */
  historyTruncated: boolean;
  currentFocus?: SectionHandle;
  lastAccess: number;
}

/** 缓存计数（F3）：验证 A/F6 改造效果的现成观测面 */
export interface CacheStats {
  hits: number;
  misses: number;
  rebuilds: number;
  evictions: number;
}

/** status 响应中单文档摘要（PRD §4.2） */
export interface DocSummary {
  document_id: string;
  path: string;
  mode: Mode;
  /** 裁定 25：已读记录与焦点回可抄把手（不再是 section_id），可直接抄进 smart_read_section */
  read_history: SectionHandle[];
  read_history_truncated: boolean;
  current_focus?: SectionHandle;
}

/** §3.1.5 规则 3：解析失败时回给 Agent 的会话内文档清单（带 path 重试即可恢复） */
export interface DocListing {
  path: string;
  title: string;
  document_id: string;
}
