/** 全局阈值常量（单一来源）。各值的产品语义见 PRD，算法依据见设计文档 §6。 */
export const CONFIG = {
  /** Q1 单节截断阈值（token） */
  sectionTokenBudget: 3000,
  /** Q2 depth 展开总预算（token） */
  depthTokenBudget: 8000,
  /** 会话 TTL：30 分钟无访问即失效，惰性清扫 */
  sessionTtlMs: 30 * 60_000,
  /**
   * 裁定 24：`heading` 歧义或查无时，一条回复里最多列几个候选节。
   * 5 是"人能一次扫完、又不至于把整份目录塞进失败信封"的取值。
   */
  headingCandidateMax: 5,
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
   * 大纲窗口主闸（裁定 22，2026-09-23）：**整次响应的字节数**上限，用 `Buffer.byteLength` 精确算。
   * 对表依据是"单次工具结果进上下文约 1 万 token"，两家独立实现都用 4 字节 ≈ 1 token 折算
   * ⇒ 1 万 token ≈ 40 KB。选字节而不选 token 是因为字节精确可数，token 只能估——
   * 这正是本裁定要绕开的"载体换了、同一把尺子低估 1.8 倍"的病根。
   */
  outlineWindowMaxBytes: 40_960,
  /**
   * 大纲窗口次闸（裁定 22）：目录文本的**物理行**数上限。开关打开时一节占两行就算两行的额度——
   * 对表依据"读文件 2000 行"数的也是物理行。两闸先到先停。
   * 折叠线（`outlineSkeletonEntryThreshold`）先于双闸发生，所以这条只对几千节量级的文档才会咬。
   */
  outlineWindowMaxLines: 2_000,
  /** 大纲单行限长（裁定 22⑥）：超出即截标题并加后缀，尾注保留。D1 逐字保真唯一的例外 */
  outlineLineMaxChars: 2_000,
  /**
   * "大目录先给骨架"的门槛（2026-09-22 裁定）：条目数超它，大纲默认只呈现前两层轮廓。
   * 动机不是省 token 而是换视角——1040 条的目录按首窗 13 条算要翻 86 趟，Agent 看到的
   * 全是第一章的细目、摸不到全书轮廓；折叠后同一预算装进来的是一条章节骨架。
   * 取 80 ≈ 首窗容量的 6 倍：六十条上下的目录一趟两趟就看完，不该对它动手脚。
   */
  outlineSkeletonEntryThreshold: 80,
  /** 结构质量落入"稀疏档"时，大纲只呈现前 N 层嵌套（更深层以 children_count 汇总，裁定 3） */
  outlineFoldKeepLevels: 2,
  /**
   * 正文首行进目录的开关（裁定 21，2026-09-22 判、2026-09-24 补③④⑤）：默认关 = 一行只有标题 + 尾注。
   * 留着不删是为了以后能做对比测试：同一份文档带/不带每节开头那句话，读的人选节准不准
   * （DESIGN §8.1 缺的那类判据，M4 评测台现成的自变量）。
   */
  outlineFirstLineEnabled: false,
  /** 追加那句取正文首行前 N 字，超出加省略号；截断放在渲染处，索引期存整句（裁定 21 细节①） */
  outlineFirstLineChars: 40,
  /**
   * 大纲满配成本 ÷ 全文 token 超此比例 → 降为 compact 档（裁定 12③：wide 型"结构好但导航贵"也须瘦身）。
   * 2026-09-24 起它瘦的对象是裁定 21 追加的正文首行，故**只在开关打开时可达**（2026-09-24 补判③）。
   */
  outlineCompactOverheadRatio: 0.5,
  /** 表格型负载达到此行数改行式 CSV 编码，以下保持 JSON（裁定 12④） */
  rowTableMinRows: 20,
  /**
   * 降级模式一个段落组的启发式 token 预算（设计 §5.2-2）。取值校准见 IMPL M2.5 C 组。
   * 刻意小于 sectionTokenBudget：组预算只管"封组"，读它时还有截断与标题/面包屑开销。
   */
  degradedChunkTokenBudget: 1500,
  /**
   * search 命中行原文的码位上限（批 B 裁定 2 紧凑配套①）：超出加 `…`。
   * 沿用旧"上下文预览 200 字符"的尺度，语义已随改判换成"每行原文限长"。
   */
  searchHitLineChars: 200,
  /**
   * search 条数闸（批 B 裁定 1）：固定上限不翻页，`limit` 入参只能往下调（超出按此值计）。
   * 依据：五家 Agent 搜索工具全是固定条数截断；单文档场景 100 条几乎用不到。
   */
  searchMaxHits: 100,
  /**
   * search 字节闸（批 B 裁定 2 紧凑配套②）：**整次响应**的字节数上限，与大纲主闸同尺
   * （40 KB ≈ 1 万 token 对表，推导见 outlineWindowMaxBytes 注释）。与条数闸先到先停。
   */
  searchResponseMaxBytes: 40_960,
  /**
   * search `context` 入参的钳制上限（2026-09-26 审查返修）：超出按此值计（与 limit 同款"只能往下调"）。
   * 没有它，调用方一个 context=100000 就能把交付单元撑到整份文件，40 KB 整响应闸被合法入参架空
   * （五路对抗审查三路独立命中）。50 已远超 grep -C 惯例（个位数），再大的上下文该走 section 精读。
   */
  searchMaxContext: 50,
  /**
   * search `query` 的码位上限（2026-09-26 审查返修）：超出按用法错误拒（-32602）。
   * payload 逐字回带 query，不设限时一个 100 KB 查询能把"整次响应 ≤40 KB"的承诺顶穿 7 倍。
   * 1000 码位对"关键词或问题"已极宽限。
   */
  searchQueryMaxChars: 1_000,
  /** 大纲 tags（批 B 裁定 4）：每节最多这么多个高频词 */
  searchTagsMax: 5,
  /** 大纲 tags（批 B 裁定 4）：单个词的码位上限，超出直接截断 */
  searchTagChars: 20,
  /** 结构质量评分权重（M2，设计 §5.4A） */
  scoreWeights: { headingDensity: 0.35, cohesion: 0.35, dispersion: 0.2, paragraphLen: 0.1 },
  strategyHintThresholds: [0.3, 0.6],
  /** hybrid 融合中语义分占比（M4，设计 §5.4B） */
  semanticWeight: 0.5,
} as const;
