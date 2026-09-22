/** 全局阈值常量（单一来源）。各值的产品语义见 PRD，算法依据见设计文档 §6。 */
export const CONFIG = {
  /** Q1 单节截断阈值（token） */
  sectionTokenBudget: 3000,
  /** Q2 depth 展开总预算（token） */
  depthTokenBudget: 8000,
  /** 会话 TTL：30 分钟无访问即失效，惰性清扫 */
  sessionTtlMs: 30 * 60_000,
  /** F4：进程级会话数上限（反模式 7 要求 TTL 与上限两者皆有），超限淘汰最久未访问 */
  sessionCountLimit: 50,
  /**
   * 单文件大小上限（G2）：超限走 Level 2 信封且**不把文件读进内存**（大小来自 stat）。
   * 2 MiB 是 2026-09-22 复核期从 20 MiB 收紧来的：这个上限的真实职责是拦住"误把数据转储当文档"，
   * 不是给正常使用留空间——2 MiB 中文约 70 万 token，早已超出任何 Agent 上下文。
   * 提醒：度量台语料里最大的一份 1.65 MiB，再往下调会先把 `bench:perf` 拒掉。用户可在配置文件里改。
   */
  maxFileSizeBytes: 2 * 1024 * 1024,
  /** 单会话已读清单保留条数（F5），超出即丢弃最旧并在 status 标注截断 */
  readHistoryLimit: 50,
  /**
   * 文档头原文进响应的字符上限：名片区动辄含整段摘要，不设闸会顶穿大纲窗预算。
   * 超限只给前段并置 truncated 位（2026-09-22 裁定"原文整段也给"的配套护栏）。
   */
  frontmatterRawCharLimit: 4000,
  /** Q3 每 session 文档解析缓存上限（LRU 淘汰） */
  perSessionDocLimit: 10,
  /**
   * 解析缓存提为进程级共享（裁定 2）：生命周期显著短于会话 TTL——
   * 产品判断"文档读完三五分钟后很少再读"。终值校准见 IMPL F 组。
   */
  parseCacheTtlMs: 5 * 60_000,
  /** 解析缓存独立字节预算（与 TTL 并用：TTL 管生命周期，字节闸管并发体量） */
  parseCacheByteBudget: 64 * 1024 * 1024,
  /**
   * 大纲首窗预算（启发式 token 单位，与信封 token_estimate 同口径）。
   * 取值理由与校准过程见 IMPL M2.5 B 组；刻意小于 sectionTokenBudget——大纲是地图不是领土。
   */
  overviewTokenBudget: 2000,
  /**
   * "大目录先给骨架"的门槛（2026-09-22 裁定）：条目数超它，大纲默认只呈现前两层轮廓。
   * 动机不是省 token 而是换视角——1040 条的目录按首窗 13 条算要翻 86 趟，Agent 看到的
   * 全是第一章的细目、摸不到全书轮廓；折叠后同一预算装进来的是一条章节骨架。
   * 取 80 ≈ 首窗容量的 6 倍：六十条上下的目录一趟两趟就看完，不该对它动手脚。
   */
  outlineSkeletonEntryThreshold: 80,
  /** 结构质量落入"稀疏档"时，大纲只呈现前 N 层嵌套（更深层以 children_count 汇总，裁定 3） */
  outlineFoldKeepLevels: 2,
  overviewPreviewChars: 80,
  /** 紧凑档（compact）下叶子节点 preview 的字符上限（裁定 12②：preview 随节点密度缩水） */
  compactPreviewChars: 30,
  /** 大纲满配成本 ÷ 全文 token 超此比例 → 降为 compact 档（裁定 12③：wide 型"结构好但导航贵"也须瘦身） */
  outlineCompactOverheadRatio: 0.5,
  /** 表格型负载达到此行数改行式 CSV 编码，以下保持 JSON（裁定 12④） */
  rowTableMinRows: 20,
  /**
   * 降级模式一个段落组的启发式 token 预算（设计 §5.2-2）。取值校准见 IMPL M2.5 C 组。
   * 刻意小于 sectionTokenBudget：组预算只管"封组"，读它时还有截断与标题/面包屑开销。
   */
  degradedChunkTokenBudget: 1500,
  searchContextChars: 200,
  /** 结构质量评分权重（M2，设计 §5.4A） */
  scoreWeights: { headingDensity: 0.35, cohesion: 0.35, dispersion: 0.2, paragraphLen: 0.1 },
  strategyHintThresholds: [0.3, 0.6],
  /** hybrid 融合中语义分占比（M4，设计 §5.4B） */
  semanticWeight: 0.5,
} as const;
