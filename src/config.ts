/** 全局阈值常量（单一来源）。各值的产品语义见 PRD，算法依据见设计文档 §6。 */
export const CONFIG = {
  /** Q1 单节截断阈值（token） */
  sectionTokenBudget: 3000,
  /** Q2 depth 展开总预算（token） */
  depthTokenBudget: 8000,
  /** 会话 TTL：30 分钟无访问即失效，惰性清扫 */
  sessionTtlMs: 30 * 60_000,
  /** Q3 每 session 文档解析缓存上限（LRU 淘汰） */
  perSessionDocLimit: 10,
  /**
   * 大纲首窗预算（启发式 token 单位，与信封 token_estimate 同口径）。
   * 取值理由与校准过程见 IMPL M2.5 B 组；刻意小于 sectionTokenBudget——大纲是地图不是领土。
   */
  overviewTokenBudget: 2000,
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
