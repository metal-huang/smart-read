/**
 * 结构化提取程度（2026-10-06 裁定 32，原 `Mode`）。
 * 只表达"这份文档被提取出了多少结构"，**不再兼任成败标记**——失败与否由 `Envelope.error` 的有无表达。
 * 连读即"结构程度：完整 / 只有段落 / 没有"。
 */
export type StructureLevel = "full" | "paragraphs" | "none";
/** 三个语义化工具名（PRD §3.1；AGENTS.md §2.1 禁止增删；status 于 2026-09-27 裁定 26 删除） */
export type ToolName = "smart_read_outline" | "smart_read_section" | "smart_read_search";

/**
 * section 唯一的跳过版本比对哨兵。必须整串相等，不接受大小写、空白或同义词。
 * 放在类型模块，让 server 的文案与 router 的运行时判断共用同一份，不产生循环依赖。
 */
export const UNVERIFIED_DOC_VERSION = "unverified";

/** smart_read_outline 入参（PRD §3.1.1） */
export interface OutlineArgs {
  path: string;
  /**
   * 续读游标（裁定 22⑤）：**就是源文件行号、从 1 数**，语义为"从这一行开始给目录"。
   * 取消"序位"这个概念后，下钻入口与翻页游标是同一个坐标系，调用方不必在两数之间换算。
   */
  outline_from_line?: number;
  /**
   * 版本戳（2026-10-02 裁定 30）：带 outline_from_line 续读时**必填**——目录跨页撕裂与正文同族，
   * 戳不符则游标作废、in-band 响应包装让它从第一页重取。首页不需要（outline 是发戳方）。
   */
  doc_version?: string;
  /**
   * frontmatter 原文按需返回开关（DESIGN 20261116，可选布尔，默认 false）。
   * 默认 false：payload.frontmatter 只给 fields，raw 不返回、raw_omitted_chars 报原文全长，
   * 省下每次 outline 的固定成本（典型文档原文占 payload 大头）。
   * true：返回 raw（仍受 CONFIG.frontmatterRawCharLimit 截断），raw_omitted_chars 报未交付字符数。
   * 不改解析口径、不改 4000 上限、不改 section/search。
   */
  frontmatter_raw?: boolean;
  /**
   * 教学样例按需开关（DESIGN 20261117，可选布尔，默认 false）。
   * false（默认）：next_actions_hint 不附固定教学样例（section 样例与 search 样例、entries 为空时的 searchHint）；
   * 功能型 hint（续读游标、frontmatter 补取、折叠展开）无条件保留；功能 hint 都没有时整体省略。
   * true：附两条教学样例，逐字与开关前一致。不改 hint 内容、不带跨调用状态、只作用于 outline。
   */
  include_hints?: boolean;
}

/** smart_read_section 入参（PRD §3.1.2；path 必填——2026-09-28 裁定 28，焦点机制退役） */
export interface SectionArgs {
  /**
   * 入口定位凭据之一（裁定 24）：目录那一行的标题文本，原样抄。按前缀匹配——
   * 超长标题在大纲里是被截断显示的，抄到前缀就够。与 `section_line` 至少给一个。
   */
  heading?: string;
  /**
   * 入口定位凭据之二（裁定 24，2026-10-06 裁定 32 §6.1 由 `line` 改名）：**落在目标章节里的任意行号**（定位用）。
   * 行号是源文件里真实印出的坐标，不是数组下标；落在哪一节就取哪一节（多层嵌套时取最深的一节）。
   * 与 `heading` 同时给出时**以标题定位、行号当核对**，且本值必须等于该节起始行（否则按坐标漂移报新范围）。
   */
  section_line?: number;
  /**
   * CAS 版本戳（2026-10-02 裁定 30，**必填**）：outline/search 响应回带它，回传它 = 并发校验——
   * 对不上说明文件变了或戳拿错了。它**不是定位凭证**：定位仍是 path + 标题/行号，它是必回的校验戳。
   * 唯一例外是完整字符串 "unverified"（2026-11-13）：跳过比对并读当前磁盘文件，响应仍回带真实戳。
   */
  doc_version: string;
  depth?: number;
  content_offset?: number;
  /**
   * 可选（2026-10-04 P4 落地，巨节中点入场）：从该行**所在段落的起点**开始给本节内容——
   * 超长章不必从头翻。只接受落在本节直接内容内的行号（落进子节按 notice 递子节定位凭据、
   * 落出本节走 in-band 失败响应包装）；与 `content_offset` 同给时以后者为准。
   */
  start_from_line?: number;
  /** 必填（裁定 28）：目录那一行不含文档坐标，读的哪份文档由它锚定 */
  path: string;
}

/**
 * search 排序模式（DESIGN 20261118 检索增强 §四）：`bm25` 是默认（与今天逐字节一致），
 * `structure` 是 opt-in——term 模式 BM25 + 结构奖励，正则模式按节深度浅→深排序。
 */
export type SearchRank = "bm25" | "structure";

/** smart_read_search 入参（PRD §3.1.3，M4 交付） */
export interface SearchArgs {
  query: string;
  /** 必填（裁定 28）：搜索范围就是这一份文档 */
  path: string;
  /** 最大返回条数（2026-12-13：默认 20，最高钳至 100；与 40 KB 字节闸先到先停） */
  limit?: number;
  /** 每条命中前后各带 N 行上下文（裁定 2：grep 的 :/- 惯例，默认 0 只给命中行） */
  context?: number;
  /**
   * 大小写敏感开关（2026-11-16，可选布尔，默认 false＝现有「一律不分大小写」行为逐字节不变）。
   * 为 true 时查询词与命中行按原样大小写切词比对，且关闭英文拼写容错兜底层（零命中即空）。
   * 不改索引结构、不增内存，也不改 context/limit/聚焦/40 KB 预算与 total_hits/shown_hits 口径。
   */
  case_sensitive?: boolean;
  /**
   * 排序模式（2026-11-18 检索增强 §四，可选，默认 "bm25"）：`bm25` 与今天排序逐字节一致；
   * `structure` 为 opt-in——term 模式加结构奖励，正则模式按节深度排序。非法值走 zod → -32602。
   */
  rank?: SearchRank;
}

/** 公共响应包装（PRD §3.2；2026-10-02 裁定 31 起无 session_id——全面无状态，版本一致性走 doc_version 戳） */
export interface Envelope {
  /** 版本戳回带（裁定 30）：下次 section/目录续读调用必须原样回传，服务端据此做并发校验 */
  doc_version?: string;
  /**
   * 结构化提取程度（2026-10-06 裁定 32，原 `mode`）：所有响应恒定回带，成功与失败都有。
   * 失败响应照实填——已读到文档的失败填该文档的真实档位，没读到文件填 `none`。
   */
  structure_level: StructureLevel;
  /** 仅在 `structure_level !== "full"` 时出现：解释为什么没给出章节树。**不承载失败原因**（裁定 32） */
  structure_level_reason?: string;
  /**
   * 业务失败原因（2026-10-06 裁定 32 新增）：**仅业务失败响应出现，成功响应恒不带**。
   * 原 `mode_reason` 承载的内容整体迁入此字段（含查无响应包装的可抄坐标）。
   * 判定失败的唯一依据是它的有无，不再看档位值。
   */
  error?: string;
  /**
   * payload JSON 的 UTF-8 字节数（2026-11-12 由顶层 size_bytes 改名）。
   * 算法是 Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")，不计整个信封。
   * 与 file_meta、children、大纲条目的 size_bytes 不是同一个数。
   */
  payload_bytes: number;
  payload: unknown;
  next_actions_hint?: string[];
  notices?: string[];
}

/** 大纲树节点（M2 由 sectionIndexer 填充，M1 mock 使用） */
interface SectionNode {
  id: string;
  title: string;
  level: number;
  lineRange: [number, number];
  /** 本节直接内容的 UTF-8 字节数（E1：原 tokenEstimate 折算退役；子树口径由 build 自底向上求和） */
  sizeBytes: number;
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
  /**
   * 本节自身直接内容（标题行至 directEndLine）的 UTF-8 字节数（2026-10-06 台账 P1-1；E1 换字节口径）：
   * `sizeBytes` 是子树口径（含后代），本字段是"depth=0 一跳实际交付量"的同尺计量，
   * 与 readSection 的 spans（sliceLines(lineRange[0], directEndLine)）同一把尺，不新造第三把尺。
   */
  directBytes: number;
  isChunk?: boolean;
  /**
   * 同一父节下同一标题文本的出现次序（1 基，2026-11-22 DESIGN 高重复标题文档适配 §三）。
   * **唯一真源**：目录行的显示序号（第 2 个起印 ` (n)`）与 section 的标题消歧都读它，
   * 因此两处永远同口径。不进 wire——`title`、匹配用的原文标题、内部 `section_id`
   * （2026-11-27 起已不出网）都不因它改变。
   */
  titleOrdinal?: number;
}

/** 带导航元数据的索引节点（children 收窄为 IndexedNode，递归树） */
export interface IndexedNode extends SectionNode {
  meta: SectionMeta;
  children: IndexedNode[];
}

/**
 * 大纲条目的**内部**形态（PRD §3.3）。层级由 `level` 显式表达、序列扁平，
 * 这样"各窗拼接 = 完整呈现序列"才是平凡事实（设计 M2.5 §4.2）。
 *
 * 注意它**不是 wire 形态**：出网载体是 Markdown 目录行（`outlineLine`），本结构只在进程内流转
 * （翻页、折叠判定、tags 装配）。因此 `section_id` 留在这里供内部对账（2026-11-27：它已从
 * section 响应的 wire 上移除，见 DESIGN 去掉wire上的section_id）。
 */
export interface OutlineEntry {
  section_id: string;
  title: string;
  level: number;
  line_range: [number, number];
  /** 本节规模（UTF-8 字节，E1：原 token_estimate 折算 token 退役） */
  size_bytes: number;
  /** 正文首行：开关关 / 有子节 / compact 瘦身时为空前哨；渲染时按字符上限截断 */
  summary_preview: string;
  /** `summary_preview` 那句自己的行号（裁定 21 补④：追加行末尾报它，不报整节范围） */
  preview_line: number;
  children_count: number;
  /**
   * 本节在**同一父节、同一标题文本**里的出现次序（1 基，2026-11-22 DESIGN 高重复标题文档适配 §三）。
   * 只服务目录行的显示序号：第 2 个起渲染成 `标题 (n)`，第 1 个不加（不给普通文档制造无谓 diff）。
   * 它不是标题的一部分——`title` 逐字仍是原文标题行，匹配用的也是原文标题。
   */
  title_ordinal: number;
  /** 本节 tags（DESIGN 20261009 裁定 T1/T6）：正文里超出标题的补充线索词——标题词已全额扣除、
   *  扣完为空则空数组；top 5、每个 ≤20 码位、按词频降序；渲染在尾注后 `[a, b]` */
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
interface ScoreMetrics {
  /** 标题数 / (全文字节数 / 2000)，raw 值（E1：字节口径，2000 字节 ≈ 旧折算 1000 token 的最坏情形标定） */
  heading_density: number;
  /** 全文字节数 / 段落数（E1：原 avg_paragraph_tokens） */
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
 * 代码区间（UTF-16 码元偏移，左闭右开；2026-11-22 DESIGN 高重复标题文档适配 §四）。
 * 只由 mdast 的 `code`（围栏 / 缩进，含围栏行与语言标记）与 `inlineCode` 节点产出——
 * 绝不按 ``` 正则认围栏（§2.3）。tags 的「代码块词」判据读它。
 *
 * 2026-11-28 从 pipeline/structureParser.ts 下沉：它是 `SearchIndex.codeSpans` 的元素类型，
 * 留在 pipeline 会让最底层的类型模块反过来依赖 pipeline（DESIGN 批 1）。
 */
export interface CodeSpan {
  start: number;
  end: number;
}

/** 搜索索引的一个建档桶（节；`PREAMBLE_DOC_ID` 桶表示首标题前的散行）。纯数据形状，2026-11-28 从 search/searchIndex.ts 下沉 */
export interface SearchSectionDoc {
  /** section_id；PREAMBLE_DOC_ID 表示首标题前的散行 */
  id: string;
  /** 属主行号（升序） */
  lines: number[];
  /** 词频表（本桶全部行的索引侧 token 计数） */
  tf: Map<string, number>;
  /** 按词切的词频表（大纲 tags 的候选源，DESIGN 20261009 裁定 T1；搜索打分不读它） */
  wordTf: Map<string, number>;
}

/**
 * 按节建立的搜索索引（`ParsedDoc.search` 的类型；DESIGN M4 search §5，裁定 2/3）。
 * 纯数据形状，2026-11-28 从 search/searchIndex.ts 下沉到最底层类型模块——它只是 `ParsedDoc`
 * 的一个字段类型，留在 search 会让 `types ↔ search/searchIndex` 成环。
 */
export interface SearchIndex {
  docs: SearchSectionDoc[];
  /** 行号 → 属主桶 id */
  lineOwner: Map<number, string>;
  /** 词 → 出现在几个桶里（BM25 的 df；大纲 tags 的功能词过滤同用这份统计——裁定 4"共用索引"） */
  docFreq: Map<string, number>;
  /** wordTf 词表自己的 df（tags 候选的 df 比率过滤，裁定 T5 读这份，与 bigram docFreq 分开记） */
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
   * 全文代码区间（UTF-16 码元偏移，左闭右开；来自 ParsedDoc.codeSpans，2026-11-22 DESIGN §四）。
   * 大纲 tags 的「代码块词」判据用它算每个候选词落在代码里的占比；搜索打分不读它。
   */
  codeSpans: CodeSpan[];
  /**
   * 全文短强调区间（UTF-16 码元偏移，左闭右开；mdast 非标题内且码点数 ≤ CONFIG.searchTagStrongMaxChars 的 strong 节点）。
   * 仅服务大纲 tags 的短强调概念加权（2026-12-13）；搜索打分不读它。
   */
  strongSpans?: CodeSpan[];
  /**
   * 全文链接/图片目标 URL 区间（UTF-16 码元偏移，左闭右开；mdast link/image 目标与 definition 节点）。
   * 仅服务大纲 tags 扣除 URL 路径与查询串噪声（2026-12-13）；搜索打分不读它。
   */
  urlSpans?: CodeSpan[];
}

/**
 * 解析产物（进程级共享，设计 §10 裁定 2）：按 docKey + 版本材料键控，跨调用复用
 *（2026-10-02 裁定 31 会话层退役后，它是进程里唯一的共享态）。
 */
export interface ParsedDoc {
  /** CAS 版本戳（裁定 30）：sha256(docKey + 版本材料)；版本材料分层——mtimeNs 带亚秒小数用 mtime+size，恰整秒（精度不可信）升级全文内容哈希 */
  docVersion: string;
  absPath: string;
  /**
   * 文档身份键（2026-10-02 裁定：同一物理文件身份只有一个）= identityFromStat(absPath, stat)：
   * stat 的 dev+ino 即物理身份（ino 报不出的卷退化回规范化路径键 identityKey，2026-10-06 复审修订）。
   * doc_version、解析缓存键、漂移/改动比对一律用它；
   * absPath 保留调用方给的形态，只服务展示（file_meta.path、hint、清单）。
   */
  docKey: string;
  mtimeMs: number;
  /**
   * 磁盘字节数（来自 stat，与 source.length 的字符数不同源）：file_meta.size_bytes 用它。
   * 语义是磁盘原始字节（I/O 参考）——随源文件编码而变，衡量读盘成本，不衡量内容量。
   * 内容量看 `charCount`（Unicode 码点数，不随编码变）。
   */
  sizeBytes: number;
  /**
   * 解码正文的 Unicode 码点数（`for...of` 按码点迭代，非 UTF-16 码元）：file_meta.char_count 用它。
   * 解析期算一次随缓存，与 `totalBytes` 同处理——不随源文件编码变（同一内容 UTF-8/GBK/UTF-16 恒定），
   * 因此衡量内容量而非 I/O 成本。
   */
  charCount: number;
  /** 全文总行数（= `lineStarts.length`，与行号坐标一致：最大合法行号 = line_count）：file_meta.line_count 用它 */
  lineCount: number;
  /** 主题线索：首个根标题原文行去井号，无标题时取文件名 */
  title: string;
  /** 结构化提取程度（裁定 32，原 `mode`） */
  structureLevel: StructureLevel;
  /** 档位成因（裁定 32，原 `modeReason`）：只在档位非 `full` 时有值，是文档的静态属性、与本次调用成败无关 */
  structureLevelReason?: string;
  source: string;
  /** 全文 UTF-8 字节数（E1：原 totalTokens 折算退役）：解析时算一次进缓存，outline 与 compact 判定直接取 */
  totalBytes: number;
  roots: IndexedNode[];
  /** M2：section_id → 节点索引 */
  index: Map<string, IndexedNode>;
  /**
   * 全文档根级段落区间（来自首次 `parseStructure` 的 `paragraphs`，1-based 含两端）：paragraph_map
   * 直接在此过滤本节直接内容范围内的段落，不再为整节重解析 mdast——巨型平铺节（如 bench 的巨型节）
   * 整节重解析会把 section 首跳从毫秒级拖到上百毫秒（性能守卫实测）。只对采样出的少数段落各解析一次
   * 小切片取行内信号，成本与节规模无关。仅供 paragraph_map 用，不进 wire。
   */
  paragraphSpans: Array<{ startLine: number; endLine: number }>;
  /**
   * paragraph_map 的进程内惰性备忘（键 = section_id）：同一文档版本下同一节只重解析一次，
   * 续读跳（content_offset）直接命中，避免每跳都付一次构造成本。随 ParsedDoc 版本失效，
   * `undefined` 值表示该节无可成条段落（也缓存，避免反复判定）。
   */
  paragraphMapCache?: Map<string, ParagraphMap | undefined>;
  /** 行号 → 源串偏移表（O(1) 行切片） */
  lineStarts: number[];
  /** 结构质量评分（overview 的 structure_quality，解析时现算随缓存） */
  score?: StructureScore;
  /** 文档头顶层标量键值（设计 §6.1）；无文档头时为 undefined */
  frontmatter?: Record<string, string>;
  /** 文档头整段原文（设计 §6.1，2026-09-22 裁定）；出口处按字符上限截断后放进顶层 `frontmatter.raw`，切掉的数量报 `raw_omitted_chars`（裁定 19） */
  frontmatterRaw?: string;
  /**
   * 文档头块在源文件里的行区间（1-based，含两侧 `---` 围栏），来自 structureParser 的 yaml 节点 position。
   * **内部字段，不进 payload**：只给 search 命中渲染判 `[frontmatter]` 归属（DESIGN 20261116_search命中区域标注 §五）。
   * 无 frontmatter（或空块）时为 undefined。
   */
  frontmatterRange?: { startLine: number; endLine: number };
  /**
   * 本次从字节解码时实际采用的编码，小写规范化（DESIGN 20261118 outline 增加 encoding 字段）：
   * 复用到 decodeBytes 已回带的 encoding，不新增解码逻辑。UTF-8 文件同样有值（"utf-8"）。
   * 只用于 outline 的 file_meta.encoding；section/search payload 不带它。
   */
  encoding: string;
  /**
   * 非 UTF-8 解码声明（DESIGN 20261116 非UTF8编码处理 §七）：本次从字节解码时所用编码的英文 notice。
   * UTF-8（含 BOM）恒为 undefined（不加 notice）；UTF-16/GB18030/探测编码各带一句。随解析缓存保存
   * （同字节同编码，公告稳定），由 outline/section/search 三条响应回带——不新增 payload 字段。
   */
  encodingNotice?: string;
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
 * 平铺超长节的段落线索菜单（2026-11-18 DESIGN 方案乙）。
 * 只在 section 响应 truncated=true 且本节无真子节时出现；有子节的节靠 `children` 导航，不发此菜单。
 * 每段一条，`clue` 是该段原文里**真实存在的逐字片段**（不是语义摘要）：按信号源优先级取第一个命中——
 * 段内加粗短语、链接锚文本、首句、该段词频 top 词；仅供定位，判断段落内容以正文为准。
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
 * 可抄定位凭据（2026-09-27 裁定 25）：breadcrumb 的位置回带用它，
 * 不再是 section_id——拿着 id 无法调 section（入参要 heading/section_line），"还能去哪"必须有"怎么去"。
 * 2026-11-27 起 `section_id` 本身也已从 wire 移除（DESIGN 去掉wire上的section_id），本结构不变。
 * `line`/`upto` 就是该节行号区间（与目录行尾注 {起-止} 同源）；`title` 是纯标题文本
 * （不带 ATX 井号，与 section_path 段同形态；降级段落组用其假名「（段落组 N）」）。
 *
 * 2026-10-06 裁定 32 §6.2：`upto` **不再是入参**（照抄进section 会吃 zod strict -32602），
 * 印刷面保留纯为导航——「这节到哪行结束」是有用信息。`line` 侧对应入参名是 `section_line`。
 */
export interface SectionHandle {
  line: number;
  upto: number;
  title: string;
}

/** 缓存计数（F3）：验证解析缓存命中/重建口径的观测面 */
export interface CacheStats {
  hits: number;
  misses: number;
  rebuilds: number;
  evictions: number;
}
