/** 全局阈值常量（单一来源）。各值的产品语义见 PRD，算法依据见设计文档 §6。 */
export const CONFIG = {
  /**
   * Q1 单节截断阈值（E1 2026-10-08 字节口径；**2026-11-17 起改双闸：字节 + 码元，先撞先停**）。
   * 字节闸 18000、码元闸 6000（=旧字节值）。中文 3 字节/字 ⇒ 6000 码元恰 18000 字节，两口径同点触顶；
   * 西文 1 字节/字符 ⇒ 码元闸 6000 与旧字节 6000 等价，单次可读量不变。标定依据沿用 E1（最坏情形
   * 中文 3 字节/字）。装得下 = 字节 ≤ 字节闸 且 码元 ≤ 码元闸，任一超即截断。设计见
   * docs/design/20261117_DESIGN_响应预算双重闸.md，实测交付量见对应 IMPL。
   */
  sectionByteBudget: 18_000,
  /** sectionByteBudget 的配对码元闸（Unicode 码点，for...of 计数，非 UTF-16 码元）：与字节闸先撞先停 */
  sectionByteBudgetMaxCodepoints: 6_000,
  /** Q2 depth 展开总预算（2026-11-17 双闸：字节闸 48000 = 16000×3，码元闸 16000 = 旧字节值，先撞先停） */
  depthByteBudget: 48_000,
  /** depthByteBudget 的配对码元闸（Unicode 码点）；48000 字节单独超 40KB 整响应闸，实际受其约束（设计 §四-4） */
  depthByteBudgetMaxCodepoints: 16_000,
  /**
   * 裁定 24：`heading` 歧义或查无时，一条回复里最多列几个候选节。
   * 5 是"人能一次扫完、又不至于把整份目录塞进失败响应包装"的取值。
   */
  headingCandidateMax: 5,
  /**
   * section `heading` 入参的 Unicode 码位上限（2026-11-11 DESIGN）。2500 覆盖现行目录整行
   * 最大构成 2182（2000 标题 + 37 截断后缀 + 34 尾注 + 111 tags）并留小幅格式演进余量；
   * 更长的源标题使用目录截断显示形态或 section_line。zod 与 JSON Schema 必须同取此值。
   */
  headingMaxChars: 2_500,
  /**
   * 单文件大小上限（G2）：超限走 Level 2 响应包装且**不把文件读进内存**（大小来自 stat）。
   * 2 MiB 是 2026-09-22 复核期从 20 MiB 收紧来的：这个上限的真实职责是拦住"误把数据转储当文档"，
   * 不是给正常使用留空间——2 MiB 中文约 70 万 token，早已超出任何 Agent 上下文。
   * 提醒：度量台语料里最大的一份 1.65 MiB，再往下调会先把 `bench:perf` 拒掉。用户可在配置文件里改。
   */
  maxFileSizeBytes: 2 * 1024 * 1024,
  /**
   * 文档头原文进响应的字符上限：frontmatter 信息区动辄含整段摘要，不设闸会顶穿大纲窗预算。
   * 超限只给前段并置 truncated 位（2026-09-22 裁定"原文整段也给"的配套护栏）。
   */
  frontmatterRawCharLimit: 4000,
  /**
   * 解析缓存进程级共享（裁定 2；2026-10-02 裁定 31 会话层退役后它是进程里唯一的共享态）：
   * 空闲 TTL 管"读完三五分钟后很少再读"。终值校准见 IMPL F 组。
   */
  parseCacheTtlMs: 5 * 60_000,
  /** 解析缓存独立字节预算（与 TTL 并用：TTL 管生命周期，字节闸管并发体量） */
  parseCacheByteBudget: 64 * 1024 * 1024,
  /**
   * 大纲窗口主闸（裁定 22，2026-09-23）：**整次响应的字节数**上限，用 `Buffer.byteLength` 精确算。
   * 对表依据是"单次工具结果进上下文约 1 万 token"，两家独立实现都用 4 字节 ≈ 1 token 折算
   * ⇒ 1 万 token ≈ 40 KB。选字节而不选 token 是因为字节精确可数，token 只能估——
   * 这正是本裁定要绕开的"载体换了、同一把尺子低估 1.8 倍"的病根。
   * 与 searchResponseMaxBytes 同值同源、有意并存为两个常量（两条独立预算，分开调互不牵连）；
   * 今天的等值关系由 tests/unit/config.test.ts 钉住。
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
   * section 响应里标题类元数据的码位限长（2026-10-09 台账 P1-11）：children[].title、
   * breadcrumb 定位凭据 title、section_path 组件、notice 里回声的节标题。超出截断并加同族可见标记。
   * 与大纲行 2000 不同尺：这些字段是导航标签（标题全文在 content 与大纲里），取与
   * searchHitLineChars 同级的 200；同节同名前缀撞名时由 children[].line / breadcrumb.line 消歧。
   */
  sectionMetaTitleChars: 200,
  /**
   * section_path 整链总长上限（码位，2026-10-09 台账 P1-11）。组件已各受 sectionMetaTitleChars
   * 封顶、嵌套深度又受标题级别（≤6）封顶，本闸是双保险：将来组件限长上调时整链仍不外溢。
   */
  sectionPathMaxChars: 2_000,
  /**
   * section 直接子节导航清单的条数闸：按文档序交付确定性前缀，超出转 outline 恢复。
   * 50 是产品导航扫描宽度上限（2026-11-10 DESIGN），不是性能推算值；普通宽度清单一律完整交付。
   */
  sectionChildrenMaxCount: 50,
  /**
   * section 直接子节导航清单的字节闸：量 JSON.stringify(children) 的 UTF-8 字节。
   * 2026-11-17 双闸：字节闸 36000（=12000×3）、码元闸 12000（=旧字节值），与条数闸及彼此先到先停；
   * 试算统一 omitted=false，使 outline 的折叠例外与正文交付状态无关。
   * 36000 单独超 40960 整响应闸，不可能单次全额交付，实际受 40KB 约束（设计 §四-4）。
   */
  sectionChildrenMaxBytes: 36_000,
  /** sectionChildrenMaxBytes 的配对码元闸（Unicode 码点）：children JSON 的码点数上限，任一超即截短 */
  sectionChildrenMaxCodepoints: 12_000,
  /**
   * paragraph_map（2026-11-18 平铺超长节段落线索菜单，DESIGN 方案乙）：只在该节被预算截断且**无真子节**时
   * 才附在 section payload 上。下面是菜单自身的四个闸（有子节靠 children 导航，不发菜单）。
   *
   * - 采样条数上限 20：段落更多时按文档序均匀采样并保首尾（设计 §四）。
   * - 菜单 JSON 编码字节上限 2048：计入 40KB 整响应闸，超限时降采样条数直到达标（设计 §五）。
   * - 单段最小规模 40 UTF-8 字节：极短碎段不单独成条，避免菜单被碎段淹没。真实语料标定（README×2 +
   *   PRD + 3 篇 design/impl，共 506 段）：p10=64B，<40B 仅 3.4%（碎段）；生成语料里成片的 24B 合成短行
   *   正是要排除的碎段。标定依据见 IMPL。
   * - clue 码位上限 20（与 searchTagChars 同值，超限按词边界截断 + 可见省略）。
   */
  paragraphMapMaxSamples: 20,
  paragraphMapMaxBytes: 2_048,
  paragraphMapMinParagraphBytes: 40,
  paragraphMapClueMaxChars: 20,
  /**
   * section_id 单个 slug 段的码位限长（2026-10-09 台账 P1-11）：id 由标题派生，不限长则
   * 6000 码位标题带出 18 KB 的 id。2026-11-27 起 id 已不再回带（wire 上的 `section_id` 移除，
   * 见 DESIGN 去掉wire上的section_id），本闸仍留着守内部索引：tags 键、paragraphMapCache 键
   * 都以它为键，6000 码位标题仍会把内存里的键撑到 18 KB。
   * 截断不带标记；同前缀撞名由既有「试到空位」去重后缀（-dup2/-dup3…）保唯一，
   * 稳定性（同版本同节同 id）不受影响。
   */
  sectionIdSlugMaxChars: 120,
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
  /**
   * 降级模式一个段落组的启发式字节预算（设计 §5.2-2；E1 2026-10-08 换字节口径：1500 token × 2）。
   * 2026-11-17 双闸：字节闸 9000（=3000×3）、码元闸 3000（=旧字节值），先撞先停。刻意小于 sectionByteBudget
   * 的对应字节闸：组预算只管"封组"，读它时还有截断与标题/面包屑开销。
   */
  degradedChunkByteBudget: 9_000,
  /** degradedChunkByteBudget 的配对码元闸（Unicode 码点）：段落组累计码点数上限，任一超即封组 */
  degradedChunkByteBudgetMaxCodepoints: 3_000,
  /**
   * 单次 section 调用除正文外的固定开销（裁定 34，2026-10-15）：用于 outline 回带的盈亏节数
   * k* = N×D / (D + N×E)。
   *
   * **2026-11-27 重标：2000 → 1500**（DESIGN 去掉wire上的section_id）。旧值 1,988 的逐字段拆解
   * （children 755 + hint 491 + 顶层 340 + breadcrumb 242 + section_path/section_id 160）里有两行
   * 被本次变更改写，按同一方法重算：
   *
   *   children        755 → 356（id 槽占 children 总额 52.9%，实测有子节样本）
   *   hint            491（未动）
   *   顶层字段        340（未动）
   *   breadcrumb      242（未动）
   *   section_path    160 → 84（section_id 槽占该行 47.6%）
   *   ────────────────────────
   *   合计          1,988 → 1,513，取整 1,500
   *
   * 实测依据（2026-11-27，本工作区 HEAD 未提交状态）：245 篇真实语料（本仓 README×2 + AGENTS
   * + docs/ 全部 .md + <本地语料目录> 均匀抽样 40 篇）共 2,015 次 section 响应，逐字段可加和拆解。
   * 同一批节的固定开销（整响应 − 正文）实测 1,255.0B → 1,040.7B（−214.3B，−17.1%），
   * 与 id 槽合计 214.3B（顶层 104.5 + children 109.8）逐字节对上。详见 IMPL。
   *
   * 只计调用边际开销：tools/list 与 instructions 在连接建立后是沉没成本，不进此值。
   * payload 结构若再精简，须同步重新标定（旧拆解式不得沿用）。
   */
  sectionEnvelopeBytes: 1_500,
  /** 盈亏节数低于此值时走「文档太小、别翻页」档（裁定 34，产品判断而非测量结果） */
  outlineSmallDocThreshold: 8,
  /**
   * search 命中行原文的码位上限（批 B 裁定 2 紧凑配套①）：超出加 `…`。
   * 沿用旧"上下文预览 200 字符"的尺度，语义已随改判换成"每行原文限长"。
   */
  searchHitLineChars: 200,
  /**
   * search 默认返回条数（2026-12-13：缺省 limit 改为 20，避免高频词在长文档上默认吐出 ~38 KB 命中清单；
   * 需要更多命中时显式传 limit / --limit，最高可调至 searchMaxHits = 100）。
   */
  searchDefaultLimit: 20,
  /**
   * search 条数闸（批 B 裁定 1）：固定上限不翻页，`limit` 入参最高钳到此值（缺省走 searchDefaultLimit）。
   * 依据：五家 Agent 搜索工具全是固定条数截断；单文档场景 100 条已覆盖绝大多数需要。
   */
  searchMaxHits: 100,
  /**
   * search 字节闸（批 B 裁定 2 紧凑配套②）：**整次响应**的字节数上限，与大纲主闸同尺
   * （40 KB ≈ 1 万 token 对表，推导见 outlineWindowMaxBytes 注释）。与条数闸先到先停。
   * 与 outlineWindowMaxBytes 同值但**有意并存为两个常量**：大纲窗与 search 响应是两条独立预算，
   * 将来要分开调时互不受牵连；今天的等值关系由 tests/unit/config.test.ts 钉住。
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
  /**
   * search `rank="structure"` 的结构奖励常量（DESIGN 20261118 检索增强 §四）。
   * term 模式的最终排序分 = 节级 BM25 + 结构奖励：title 行命中加 `searchRankTitleBonus/节深度`（越浅越高），
   * tag（frontmatter）行命中加 `searchRankTagBonus`，body 行不加。默认 `rank="bm25"` 完全不加，行为不变。
   * 取值用真实语料标定（base/structured-chapters 等），标定依据与加权前后排序对比见
   * docs/tech/impl/20261118_IMPL_检索增强.md。
   */
  searchRankTitleBonus: 1.0,
  /** tag（frontmatter）行命中的小额结构奖励；远小于 title，避免 frontmatter 抢排名 */
  searchRankTagBonus: 0.2,
  /** 大纲 tags（批 B 裁定 4）：每节最多这么多个候选词 */
  searchTagsMax: 5,
  /** 大纲 tags（批 B 裁定 4）：单个词的码位上限，超出直接截断 */
  searchTagChars: 20,
  /**
   * 大纲 tags 的「代码块词」判据阈值（DESIGN 20261122 高重复标题文档适配 §四，2026-11-22）：
   * 对每个候选词算「落在代码区间内的出现次数 ÷ 本节出现次数」，占比 ≥ 本值即视为代码词。
   * 代码区间 = mdast 的 code 节点（围栏 / 缩进，含围栏行与语言标记）与 inlineCode 节点，
   * 不靠正则认围栏（§2.3）。标定依据与前后对照数字见
   * docs/tech/impl/20261122_IMPL_高重复标题文档适配.md。
   */
  searchTagCodeRatioThreshold: 0.8,
  /**
   * 代码词的处置取舍：true = 直接剔除（默认——日志类文档的 JSON 键名整批消失）；
   * false = 只降权（排在非代码词之后，仍有空位时才补上）。两态都有单测钉住。
   */
  searchTagCodeWordsDrop: true,
  /**
   * 大纲 tags 打分与动态截断参数（2026-12-13 基于 26 篇真实文档仿真标定）：
   * - `searchTagIdfWeight`：温和 IDF 权重，得分 = `tf × (1 + 0.35·ln((N+1)/(df+1))) × strongBoost`；
   *   线性 tf 保证反复出现的核心主题不被孤立路人词压过，温和 IDF 让本节独有的专有名词在同频或略低频时脱颖而出。
   * - `searchTagStrongBoost`：正文中短 `mdast` `strong` 强调词组（码点数 ≤ `searchTagStrongMaxChars`）的加权倍数；
   *   限制在 12 码点以内避免把整句加粗口号里的普通词顶上来。
   * - `searchTagMinPRatio`：相对本节最高分 `s_max` 的动态截断比例（`min_p`），主次悬殊时宁缺毋滥，不拿低频词凑满 5 个。
   * - `searchTagTf1MinSectionWords`：有效候选总词次 ≥ 本值的非超短节中，无加粗的孤立 `tf=1` 词不入场。
   */
  searchTagIdfWeight: 0.35,
  searchTagStrongBoost: 1.25,
  searchTagStrongMaxChars: 12,
  searchTagMinPRatio: 0.45,
  searchTagTf1MinSectionWords: 25,
  /**
   * 结构质量评分权重（M2，设计 §5.4A）。**当前为实验性特性（2026-10-16 裁定，默认关）**。
   * 2026-10-17 已完成第一批口径重校准：衔接率与离散度改用词级切分（锁 ICU，不跟随 jieba），
   * 中英直译 en/zh 总分比从 1.233 收敛到 0.981；端点按总分分布对齐重标，0.3 / 0.6 阈值语义不变。
   * 仍默认关：开关状态与「实验性」定位不变，需在配置文件 `structureQuality.enabled: true` 显式开启。
   * 评分器与四项指标保留不删除（2026-10-17 裁定）：方向是口径重校准，不是移除。
   */
  scoreWeights: { headingDensity: 0.35, cohesion: 0.35, dispersion: 0.2, paragraphLen: 0.1 },
  strategyHintThresholds: [0.3, 0.6],
  /** hybrid 融合中语义分占比（M4，设计 §5.4B） */
  semanticWeight: 0.5,
} as const;
