/** 全局阈值常量（单一来源）。 */
export const CONFIG = {
  /**
   * 单节截断字节闸：与 `sectionByteBudgetMaxCodepoints` 组成双闸（先撞先停）。
   * 中文按 3 字节/字计，6000 码点恰对应 18000 字节；西文按 1 字节/字符计，受 6000 码点闸约束。
   * 仅当 UTF-8 字节数与 Unicode 码点数均未超限时完整交付，任一超限即截断。
   */
  sectionByteBudget: 18_000,
  /** `sectionByteBudget` 的配对码点闸（Unicode 码点，非 UTF-16 码元）：与字节闸先撞先停 */
  sectionByteBudgetMaxCodepoints: 6_000,
  /** `depth` 展开总字节预算：与 `depthByteBudgetMaxCodepoints` 组成双闸（先撞先停） */
  depthByteBudget: 48_000,
  /** `depthByteBudget` 的配对码点闸（Unicode 码点）；48000 字节单次展开仍受 40 KB 整响应闸约束 */
  depthByteBudgetMaxCodepoints: 16_000,
  /** `heading` 歧义或查无时，单次失败响应最多列出的候选节数量 */
  headingCandidateMax: 5,
  /**
   * section `heading` 入参的 Unicode 码位上限。2500 覆盖目录整行最大构成
   * （2000 标题 + 37 截断后缀 + 34 尾注 + 111 tags）并留余量；
   * 更长的源标题使用目录截断显示形态或 `section_line`。zod 与 JSON Schema 同取此值。
   */
  headingMaxChars: 2_500,
  /**
   * 单文件大小上限：超限返回 Level 2 响应包装且不把文件读入内存（大小取自 stat）。
   * 旨在拦截误把巨型数据转储当文档读取；度量语料最大文件约 1.65 MiB。可在配置文件中覆写。
   */
  maxFileSizeBytes: 2 * 1024 * 1024,
  /**
   * 文档头原文进入响应的字符上限：防止超长 frontmatter 摘要顶穿大纲窗口预算；
   * 超限时只返回前段并标记 truncated。
   */
  frontmatterRawCharLimit: 4000,
  /** frontmatter `fields` 单字段值的 Unicode 码点上限：超限按码点截短并标注省略量，避免挤爆 40KB 目录主窗 */
  frontmatterFieldValueMaxChars: 200,
  /** frontmatter `fields` 键名的 Unicode 码点上限：超长异常键名整键省略不篡改键名 */
  frontmatterFieldKeyMaxChars: 120,
  /** frontmatter `fields` 整体 JSON 的 UTF-8 字节总帽：防多个高转义字段叠加挤占 40KB 目录主窗 */
  frontmatterFieldsMaxBytes: 4_096,
  /** 进程级解析缓存空闲 TTL（毫秒）：缓存是进程内唯一共享状态 */
  parseCacheTtlMs: 5 * 60_000,
  /** 解析缓存独立字节预算：与 TTL 并用，分别约束并发体量与生命周期 */
  parseCacheByteBudget: 64 * 1024 * 1024,
  /**
   * 大纲窗口主闸：整次响应的 UTF-8 字节数上限（`Buffer.byteLength` 精确计数，40 KB ≈ 1 万 token）。
   * 与 `searchResponseMaxBytes` 同值但有意保留为两条独立预算，便于各自调整。
   */
  outlineWindowMaxBytes: 40_960,
  /**
   * 大纲窗口次闸：目录文本物理行数上限（正文首行开关打开时一节占两行即计两行），与主闸先到先停。
   * 骨架折叠门槛（`outlineSkeletonEntryThreshold`）先于本闸触发，因此主要约束数千节级文档。
   */
  outlineWindowMaxLines: 2_000,
  /** 大纲单行标题限长（码位）：超出即截断标题并加可见后缀，尾注保留 */
  outlineLineMaxChars: 2_000,
  /**
   * section 响应中标题类元数据的码位限长：`children[].title`、`breadcrumb.title`、`section_path` 组件、
   * notice 中回显的节标题。超出截断并加可见后缀；同前缀撞名由 `line` 消歧。
   */
  sectionMetaTitleChars: 200,
  /** `section_path` 整链总长上限（码位）：在单组件限长与标题层级（≤6）之外提供兜底保护 */
  sectionPathMaxChars: 2_000,
  /** section 直接子节导航清单条数上限：按文档序交付确定性前缀，超出时指引通过 outline 浏览 */
  sectionChildrenMaxCount: 50,
  /**
   * section 直接子节导航清单字节闸（量 `JSON.stringify(children)` 的 UTF-8 字节）：
   * 与 `sectionChildrenMaxCodepoints` 及条数闸先到先停；试算统一按 `omitted=false`，
   * 实际交付同时受 40 KB 整响应闸约束。
   */
  sectionChildrenMaxBytes: 36_000,
  /** `sectionChildrenMaxBytes` 的配对码点闸（Unicode 码点）：children JSON 码点数上限，任一超即截短 */
  sectionChildrenMaxCodepoints: 12_000,
  /**
   * 平铺超长节段落线索菜单（`paragraph_map`）阈值：仅在该节被预算截断且无真子节时附带。
   * - `paragraphMapMaxSamples`：采样条数上限，段落更多时按文档序均匀采样并保留首尾。
   * - `paragraphMapMaxBytes`：菜单 JSON 编码字节上限，计入 40 KB 整响应闸，超限时降采样直至达标。
   * - `paragraphMapMinParagraphBytes`：单段最小 UTF-8 字节数，过滤极短碎段避免淹没菜单。
   * - `paragraphMapClueMaxChars`：单条线索码位上限（超限按词边界截断并加省略号）。
   */
  paragraphMapMaxSamples: 20,
  paragraphMapMaxBytes: 2_048,
  paragraphMapMinParagraphBytes: 40,
  paragraphMapClueMaxChars: 20,
  /**
   * 内部索引键 `section_id` 单个 slug 段的码位上限（不随 wire 返回，但用于 tags 与段落菜单缓存键）：
   * 防止超长标题撑大内存键；截断不加标记，同名冲突由 `-dup2/-dup3…` 后缀保唯一。
   */
  sectionIdSlugMaxChars: 120,
  /** 大目录骨架折叠门槛：条目数超限时大纲默认只呈现前两层轮廓，避免首窗全被第一章细目占满 */
  outlineSkeletonEntryThreshold: 80,
  /** 稀疏结构或触发骨架折叠时，大纲默认保留的顶层标题层数（更深层以 children_count 汇总） */
  outlineFoldKeepLevels: 2,
  /** 正文首行进目录开关：默认关闭（每节仅标题 + 尾注）；保留作实验对照自变量 */
  outlineFirstLineEnabled: false,
  /** 目录正文首行截取长度（码位），超出加省略号；索引期存整句、渲染期截断 */
  outlineFirstLineChars: 40,
  /** 大纲满配成本 ÷ 全文 token 超此比例时降为 compact 档（仅 `outlineFirstLineEnabled` 开启时生效） */
  outlineCompactOverheadRatio: 0.5,
  /**
   * 降级模式单段落组字节预算：与 `degradedChunkByteBudgetMaxCodepoints` 组成双闸（先撞先停）。
   * 刻意小于 `sectionByteBudget`，为读取时的截断与标题/面包屑开销留出余量。
   */
  degradedChunkByteBudget: 9_000,
  /** `degradedChunkByteBudget` 的配对码点闸（Unicode 码点）：段落组累计码点数上限，任一超即封组 */
  degradedChunkByteBudgetMaxCodepoints: 3_000,
  /**
   * 单次 section 调用除正文外的估算固定开销（字节），用于计算 outline 盈亏节数
   * `k* = N×D / (D + N×E)`。仅计调用边际开销（不含连接建立后的 tools/list 与 instructions）；
   * 若 section 响应包装结构显著精简，需同步重新标定。
   */
  sectionEnvelopeBytes: 1_500,
  /** 盈亏节数低于此值时提示文档较小、可直接阅读而非多跳翻页 */
  outlineSmallDocThreshold: 8,
  /** search 命中行原文的码位上限，超出以 `…` 省略 */
  searchHitLineChars: 200,
  /** search 缺省返回条数：避免高频词在长文档上默认吐出过大命中清单，显式传 `limit` 可调高至 `searchMaxHits` */
  searchDefaultLimit: 20,
  /** search 条数硬上限（固定上限不翻页）：`limit` 入参最高钳制到此值 */
  searchMaxHits: 100,
  /**
   * search 字节闸：整次响应的 UTF-8 字节数上限（40 KB ≈ 1 万 token），与条数闸先到先停。
   * 与 `outlineWindowMaxBytes` 同值但有意保留为独立常量，便于分开调整。
   */
  searchResponseMaxBytes: 40_960,
  /** search `context` 入参上限：超出钳制到此值，防止大上下文撑穿 40 KB 整响应闸 */
  searchMaxContext: 50,
  /** search `query` 码位上限：超出按 -32602 拒绝，防止回显巨型查询词顶穿 40 KB 整响应闸 */
  searchQueryMaxChars: 1_000,
  /**
   * search `rank="structure"` 的标题行结构奖励常量：
   * term 模式最终排序分 = 节级 BM25 + 结构奖励，title 行命中加 `searchRankTitleBonus / 节深度`（越浅越高），
   * 默认 `rank="bm25"` 不加分。
   */
  searchRankTitleBonus: 1.0,
  /** `rank="structure"` 下 tag（frontmatter）行命中的小额结构奖励，远小于 title 避免 frontmatter 抢排名 */
  searchRankTagBonus: 0.2,
  /** 大纲 tags：每节最多提取的候选词个数 */
  searchTagsMax: 5,
  /** 大纲 tags：单个候选词的码位上限，超出直接截断 */
  searchTagChars: 20,
  /**
   * 大纲 tags 的代码块词判据阈值：候选词落在 mdast `code`/`inlineCode` 区间内的出现占比
   * 达到本阈值即视为代码词。
   */
  searchTagCodeRatioThreshold: 0.8,
  /** 代码词处置策略：true 直接剔除（默认），false 降权排在非代码词之后 */
  searchTagCodeWordsDrop: true,
  /**
   * 大纲 tags 打分与动态截断参数：
   * - `searchTagIdfWeight`：温和 IDF 权重，得分 = `tf × (1 + w·ln((N+1)/(df+1))) × strongBoost`。
   * - `searchTagStrongBoost`：正文中短 `mdast` `strong` 强调词组（码点数 ≤ `searchTagStrongMaxChars`）的加权倍数。
   * - `searchTagStrongMaxChars`：享受加粗加权的短词组最大码点数，避免把整句加粗里的普通词顶上来。
   * - `searchTagMinPRatio`：相对本节最高分 `s_max` 的动态截断比例，主次悬殊时不拿低频词凑数。
   * - `searchTagTf1MinSectionWords`：有效候选总词次达到本值的非超短节中，无加粗的孤立 `tf=1` 词不入场。
   */
  searchTagIdfWeight: 0.35,
  searchTagStrongBoost: 1.25,
  searchTagStrongMaxChars: 12,
  searchTagMinPRatio: 0.45,
  searchTagTf1MinSectionWords: 25,
  /**
   * 结构质量评分权重（实验性特性，默认关闭，需在配置文件 `structureQuality.enabled: true` 显式开启）。
   * 衔接率与离散度固定采用 ICU 词级切分，与 `strategyHintThresholds`（0.3 / 0.6）配套分档。
   */
  scoreWeights: { headingDensity: 0.35, cohesion: 0.35, dispersion: 0.2, paragraphLen: 0.1 },
  strategyHintThresholds: [0.3, 0.6],
} as const;
