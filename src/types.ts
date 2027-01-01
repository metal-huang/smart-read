/**
 * 结构化提取程度：只表达这份文档被提取出了多少结构，不兼任成败标记——成败由 `Envelope.error` 有无表达。
 */
export type StructureLevel = "full" | "paragraphs" | "none";
/** 三个语义化阅读工具名 */
export type ToolName = "smart_read_outline" | "smart_read_section" | "smart_read_search";

/**
 * section 唯一的跳过版本比对哨兵。必须整串相等，不接受大小写、空白或同义词。
 * 放在类型模块，让 server 的文案与 router 的运行时判断共用同一份，不产生循环依赖。
 */
export const UNVERIFIED_DOC_VERSION = "unverified";

/** smart_read_outline 入参 */
export interface OutlineArgs {
  path: string;
  /** 续读游标：1-based 源文件行号，语义为"从这一行开始给目录"，与下钻入口同一坐标系 */
  outline_from_line?: number;
  /** 版本戳：带 outline_from_line 续读时必填；戳不符则游标失效，需从首页重取。首页无需传入 */
  doc_version?: string;
  /**
   * frontmatter 原文按需返回开关（默认 false）。
   * false：payload.frontmatter 只给 fields，省略 raw 并在 raw_omitted_chars 报原文全长；
   * true：回带 raw（受 CONFIG.frontmatterRawCharLimit 截断），raw_omitted_chars 报未交付字符数。
   */
  frontmatter_raw?: boolean;
  /**
   * 教学样例按需开关（默认 false）。
   * false：next_actions_hint 仅保留功能型 hint（续读、frontmatter 补取、折叠展开），无功能 hint 时整体省略；
   * true：额外追加固定教学样例。
   */
  include_hints?: boolean;
}

/** smart_read_section 入参 */
export interface SectionArgs {
  /** 定位凭据之一：目录那一行的标题文本（支持按前缀匹配截断标题），与 `section_line` 至少给一个 */
  heading?: string;
  /**
   * 定位凭据之二：落在目标章节内的 1-based 源文件行号（多层嵌套取最深节）。
   * 与 `heading` 同时给出时以标题定位、行号作核对（非该节起始行则照读并在 notices 报当前范围）。
   */
  section_line?: number;
  /**
   * 必填 CAS 版本戳：回传上一响应的 `doc_version` 做并发校验；
   * 唯一例外是完整字符串 "unverified"，跳过比对并读当前磁盘文件，响应仍回带真实戳。
   */
  doc_version: string;
  depth?: number;
  content_offset?: number;
  /**
   * 超长节中点入场：从该行所在段落起点开始交付内容。
   * 落进子节时在 notice 递子节凭据，落出本节走 in-band 失败；与 `content_offset` 同给时后者优先。
   */
  start_from_line?: number;
  /** 必填：目标文档路径 */
  path: string;
}

/** search 排序模式：`bm25` 为默认，`structure` 在 term 模式加结构奖励、正则模式按节深度浅→深排序 */
export type SearchRank = "bm25" | "structure";

/** smart_read_search 入参 */
export interface SearchArgs {
  query: string;
  /** 必填：搜索限定在这份文档内 */
  path: string;
  /** 最大返回条数（默认 20，最高钳至 100；与 40 KB 字节闸先到先停） */
  limit?: number;
  /** 每条命中前后各带 N 行上下文（默认 0 只给命中行） */
  context?: number;
  /** 大小写敏感开关（默认 false）；为 true 时精确区分大小写并关闭英文拼写容错兜底层 */
  case_sensitive?: boolean;
  /** 排序模式（默认 "bm25"）；非法值由 zod 校验拒绝 */
  rank?: SearchRank;
}

/** 公共响应包装（无状态，版本一致性由 doc_version 承担） */
export interface Envelope {
  /** 版本戳回带：下次 section / 目录续读调用原样回传用于并发校验 */
  doc_version?: string;
  /** 结构化提取程度：成功与失败响应均恒定回带（未读到文件填 `none`） */
  structure_level: StructureLevel;
  /** 仅在 `structure_level !== "full"` 时出现：解释结构提取受限原因，不承载业务失败原因 */
  structure_level_reason?: string;
  /** 业务失败原因：仅业务失败响应出现，成功响应恒不带，是判定成败的唯一依据 */
  error?: string;
  /**
   * payload JSON 的 UTF-8 字节数：`Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")`，
   * 不计信封其余字段，与 file_meta / children / 大纲条目的 size_bytes 口径不同。
   */
  payload_bytes: number;
  payload: unknown;
  next_actions_hint?: string[];
  notices?: string[];
}

/** 大纲树节点 */
interface SectionNode {
  id: string;
  title: string;
  level: number;
  lineRange: [number, number];
  /** 本节子树（含后代）内容的 UTF-8 字节数（由索引构建自底向上汇总） */
  sizeBytes: number;
  /** 正文首行整句（索引期不截断，渲染期按字符上限截断） */
  preview: string;
  /** `preview` 所在源文件行号 */
  previewLine: number;
  children: SectionNode[];
}

/** 内部导航与范围元数据（wire 输出时剥离） */
export interface SectionMeta {
  parentId?: string;
  /** 同级邻位（文档序）：前一个 / 后一个 + 同级总数（不含自身），避免展开全量兄弟列表 */
  prevSiblingId?: string;
  nextSiblingId?: string;
  siblingsTotal: number;
  /** 直接内容（不含子节）结束行，1-based inclusive */
  directEndLine: number;
  /**
   * 本节自身直接内容（标题行至 directEndLine）的 UTF-8 字节数：
   * 与 `sizeBytes`（子树口径）成对，衡量 depth=0 单跳全量交付体积。
   */
  directBytes: number;
  isChunk?: boolean;
  /**
   * 同一父节下同一标题文本的出现次序（1-based）：
   * 目录行显示序号（第 2 个起印 ` (n)`）与 section 标题消歧共用此字段；不改变原 `title` 与内部 `section_id`。
   */
  titleOrdinal?: number;
}

/** 带导航元数据的索引节点（递归树） */
export interface IndexedNode extends SectionNode {
  meta: SectionMeta;
  children: IndexedNode[];
}

/**
 * 大纲条目的内部形态：层级由 `level` 显式表达、序列扁平，使各翻页窗口拼接即完整呈现序列。
 * 仅在进程内流转（翻页、折叠判定、tags 装配）；出网载体为 Markdown 目录行，故保留 `section_id` 供内部对账。
 */
export interface OutlineEntry {
  section_id: string;
  title: string;
  level: number;
  line_range: [number, number];
  /** 本节规模（UTF-8 字节） */
  size_bytes: number;
  /** 正文首行：开关关 / 有子节 / compact 瘦身时为空串；渲染时按字符上限截断 */
  summary_preview: string;
  /** `summary_preview` 所在行号 */
  preview_line: number;
  children_count: number;
  /** 同一父节下同一标题文本的 1-based 出现次序；第 2 个起渲染为 `标题 (n)`，不影响原 `title` */
  title_ordinal: number;
  /** 正文里超出标题的补充线索词（top 5、每个 ≤20 码位，渲染在尾注后 `[a, b]`） */
  tags: string[];
}

export interface Presentation {
  /** tree = 未折叠完整树；compact = 导航成本过高时收起首行追加；flattened = 有折叠或降级平铺 */
  form: "tree" | "compact" | "flattened";
  /** 折叠线（嵌套深度，根为 1）：深度大于它的条目不进序列；null = 未折叠 */
  folded_below_level: number | null;
  /** 条目载体：markdown = 大纲目录行文本；rows / json 留给列表类负载 */
  encoding: "markdown" | "rows" | "json";
}

/** renderOutline 的产物：折叠后的呈现序列（随解析缓存保存） */
export interface RenderedOutline {
  entries: OutlineEntry[];
  /** 未折叠时的条目总数（= 全文节数），供 form 与实际形态一致性断言 */
  totalEntries: number;
  presentation: Presentation;
}

/** 结构质量评分（structureScorer 产出） */
interface ScoreMetrics {
  /** 标题数 / (全文字节数 / 2000)，raw 值 */
  heading_density: number;
  /** 全文字节数 / 段落数 */
  avg_paragraph_bytes: number;
  /** 相邻段落词级 Jaccard 重叠率均值（ICU 切词；功能词按段落文档频率自适应剔除） */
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
 * 代码区间（UTF-16 码元偏移，左闭右开）。
 * 由 mdast 的 `code`（围栏 / 缩进，含围栏行与语言标记）与 `inlineCode` 节点产出；供大纲 tags 的代码词占比判定使用。
 */
export interface CodeSpan {
  start: number;
  end: number;
}

/** 搜索索引的一个建档桶（节；`PREAMBLE_DOC_ID` 桶表示首标题前的散行） */
export interface SearchSectionDoc {
  /** section_id；PREAMBLE_DOC_ID 表示首标题前的散行 */
  id: string;
  /** 属主行号（升序） */
  lines: number[];
  /** 词频表（本桶全部行的索引侧 token 计数） */
  tf: Map<string, number>;
  /** 按词切的词频表（大纲 tags 的候选源；搜索打分不读它） */
  wordTf: Map<string, number>;
}

/** 按节建立的搜索索引（`ParsedDoc.search` 的类型） */
export interface SearchIndex {
  docs: SearchSectionDoc[];
  /** 行号 → 属主桶 id */
  lineOwner: Map<number, string>;
  /** 词 → 出现在几个桶里（BM25 的 df） */
  docFreq: Map<string, number>;
  /** wordTf 词表自己的 df（tags 候选的 df 比率过滤读此表，与 bigram docFreq 分开记） */
  wordDocFreq: Map<string, number>;
  /** 全文词表（fuzzy 扩展的候选池） */
  vocab: Set<string>;
  /** 可印锚点的节（结构化模式的真标题节；chunk 与 PREAMBLE 不在内）：id → 节点 */
  anchorable: Map<string, IndexedNode>;
  /**
   * 行号 → 该行作为真标题行（可锚定节点 lineRange[0]）时的节嵌套深度（根=1）。
   * 只收真标题行；body 行与 tag 行不在表内。结构奖励与字段判定（title 行）都读它。
   */
  titleLineDepth: Map<number, number>;
  /** 节 id → 嵌套深度（根节=1；PREAMBLE=0；chunk 桶=1）。正则 rank=structure 排序用 */
  depthByDocId: Map<string, number>;
  /**
   * frontmatter 块行区间（1-based 含围栏）：判定 tag 行用。由 buildParsedDoc 建索引后回填
   * （ParsedDoc.frontmatterRange 透传），无 frontmatter 时为 undefined。
   */
  frontmatterRange?: { startLine: number; endLine: number };
  /** 原文与行偏移表（ParsedDoc 那份的引用，随文档版本共生死；命中行取词与渲染取原文都靠它） */
  source: string;
  lineStarts: number[];
  /**
   * 全文代码区间（UTF-16 码元偏移，左闭右开）。
   * 大纲 tags 用于计算候选词落在代码里的占比；搜索打分不读它。
   */
  codeSpans: CodeSpan[];
  /**
   * 全文短强调区间（UTF-16 码元偏移，左闭右开；mdast 非标题内且码点数 ≤ CONFIG.searchTagStrongMaxChars 的 strong 节点）。
   * 仅服务大纲 tags 的短强调概念加权；搜索打分不读它。
   */
  strongSpans?: CodeSpan[];
  /**
   * 全文链接/图片目标 URL 区间（UTF-16 码元偏移，左闭右开；mdast link/image 目标与 definition 节点）。
   * 仅服务大纲 tags 扣除 URL 路径与查询串噪声；搜索打分不读它。
   */
  urlSpans?: CodeSpan[];
  /** 检索侧 bigram/单字词表（tf/docFreq/vocab）是否已填充；惰性骨架初建时为 false */
  searchTermsReady?: boolean;
  /** 词级词频表（wordTf/wordDocFreq）是否已填充；惰性骨架初建时为 false */
  wordTermsReady?: boolean;
}

/** 解析产物（进程级共享缓存条目）：按 docKey + 版本材料键控，跨调用复用 */
export interface ParsedDoc {
  /** CAS 版本戳：sha256(docKey + 版本材料)；mtimeNs 带亚秒小数用 mtime+size，恰整秒升级全文内容哈希 */
  docVersion: string;
  absPath: string;
  /**
   * 文档身份键 = identityFromStat(absPath, stat)：stat 的 dev+ino 为物理身份（无可靠 ino 时退化回规范化路径键）。
   * doc_version、解析缓存键与改动比对一律用它；absPath 保留调用方形态仅用于展示。
   */
  docKey: string;
  mtimeMs: number;
  /**
   * 磁盘字节数（来自 stat，随源文件编码而变）：file_meta.size_bytes 用它，衡量 I/O 体积。
   * 内容量看 `charCount`（Unicode 码点数，不随编码变）。
   */
  sizeBytes: number;
  /** 解码正文的 Unicode 码点数（不随源文件编码变）：file_meta.char_count 用它 */
  charCount: number;
  /** 全文总行数（= `lineStarts.length`，最大合法行号 = line_count）：file_meta.line_count 用它 */
  lineCount: number;
  /** 主题线索：首个根标题原文行去井号，无标题时取文件名 */
  title: string;
  /** 结构化提取程度 */
  structureLevel: StructureLevel;
  /** 档位成因：只在档位非 `full` 时有值，是文档静态属性、与本次调用成败无关 */
  structureLevelReason?: string;
  source: string;
  /** 全文 UTF-8 字节数：解析时算一次进缓存，outline 与 compact 判定直接取 */
  totalBytes: number;
  roots: IndexedNode[];
  /** section_id → 节点索引 */
  index: Map<string, IndexedNode>;
  /**
   * 全文档根级段落区间（1-based 含两端）：paragraph_map 直接在此过滤本节范围内的段落，
   * 只对采样出的少数段落各自局部解析行内信号，避免重解析整节 mdast。仅供内部使用，不进 wire。
   */
  paragraphSpans: Array<{ startLine: number; endLine: number }>;
  /**
   * paragraph_map 的进程内惰性备忘（键 = section_id）：同一文档版本下同一节只构造一次，
   * 续读跳直接命中；`undefined` 值表示该节无可成条段落（同样缓存）。
   */
  paragraphMapCache?: Map<string, ParagraphMap | undefined>;
  /** 行号 → 源串偏移表（O(1) 行切片） */
  lineStarts: number[];
  /** 结构质量评分（解析时现算随缓存） */
  score?: StructureScore;
  /** 文档头顶层标量键值；无文档头时为 undefined */
  frontmatter?: Record<string, string>;
  /** 文档头整段原文；出口处按字符上限截断后放入 `frontmatter.raw`，切掉的数量报 `raw_omitted_chars` */
  frontmatterRaw?: string;
  /**
   * 文档头块在源文件里的行区间（1-based，含两侧 `---` 围栏）。
   * 内部字段，不进 payload：供 search 命中渲染判断 `[frontmatter]` 归属；无 frontmatter 时为 undefined。
   */
  frontmatterRange?: { startLine: number; endLine: number };
  /** 本次解码采用的小写编码名（含 "utf-8"），用于 outline 的 file_meta.encoding */
  encoding: string;
  /**
   * 非 UTF-8 解码声明（英文 notice）：UTF-8（含 BOM）恒为 undefined；
   * UTF-16/GB18030/探测编码各带一句，由 outline/section/search 三条响应回带。
   */
  encodingNotice?: string;
  /** 折叠后的呈现序列（首次请求 outline 时惰性构建并随文档版本缓存，使后续翻页请求为 O(窗)） */
  outline?: RenderedOutline;
  /** 按节搜索索引骨架（词表按需惰性填充并随文档版本缓存，大纲 tags 与搜索打分按需各取所需） */
  search: SearchIndex;
  /** 内存记账权重（字节）：解析缓存按它做字节上限淘汰，惰性补建词表时同步累加 */
  weightBytes: number;
  /** 缓存簿记：最后一次被访问的时刻，驱动空闲 TTL 与 LRU */
  lastAccess: number;
}

/**
 * 平铺超长节的段落线索菜单。
 * 只在 section 响应 truncated=true 且本节无真子节时出现；有子节的节靠 `children` 导航。
 * 每段一条，`clue` 为该段原文里的逐字片段（按加粗短语、链接锚文本、首句、高频词优先级择一），仅供定位。
 */
export interface ParagraphMapEntry {
  /** 该段起始源行号（1-based，可直接抄进 `start_from_line`） */
  start_line: number;
  /** 该段原文的 UTF-8 字节数 */
  size_bytes: number;
  /** 从该段原文逐字摘出的线索片段（≤ paragraphMapClueMaxChars 码位，超限按词边界截断并可见省略） */
  clue: string;
}

export interface ParagraphMap {
  /** 本节通过最小规模过滤后的段落真实总数 */
  total_paragraphs: number;
  /** 本次实际给出的条数（受采样上限与字节闸约束，可能小于 total_paragraphs） */
  sampled: number;
  paragraphs: ParagraphMapEntry[];
}

/**
 * 可抄定位凭据：breadcrumb 位置回带用它。
 * `line` 对应 section 入参 `section_line`；`upto` 仅供导航展示，不是入参；`title` 为无井号纯标题文本。
 */
export interface SectionHandle {
  line: number;
  upto: number;
  title: string;
}

/** 解析缓存命中/重建/淘汰观测计数 */
export interface CacheStats {
  hits: number;
  misses: number;
  rebuilds: number;
  evictions: number;
}
