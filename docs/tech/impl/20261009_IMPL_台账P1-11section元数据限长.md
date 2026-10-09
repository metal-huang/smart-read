# IMPL：台账 P1-11 —— section 响应标题类元数据限长（2026-10-09）

> 类型：IMPL（实现落地记录）· 状态：**已落地并全绿**
> 任务来源：本地工程台账『四路对抗复审汇总与专项修复台账』P1-11（2026-10-08 立案，对抗审查 agent-6598f36f 实测坐实）。
> PRD 升版：[PRD v1.41](../../prd/20260914_PRD_结构感知渐进式文档阅读.md)（§3.1.2 描述、§3.4 要点、第六部分反模式 9 判定口径同步）；DESIGN 回写：[M1 骨架 §5.1](../../design/20260914_DESIGN_M1骨架.md)（slug 段限长一步）。
> 本文只写"具体怎么落的"：根因、为什么 9 月底提过却丢了、常量取值、前后实测、文件清单、残余风险。

---

## 1. 根因与"丢失修复"的来路

**根因**：`src/pipeline/sectionIndexer.ts` 的 `node.title` = 标题行原文（D1 逐字保真），长度只受单文件 2 MiB 上限约束。section 响应的正文本体有预算闸（`sectionByteBudget` / `depthByteBudget`），但元数据零预算——`children[].title`、`section_path`、breadcrumb `title` 三处原文直出；同根的 `section_id` slug 段也由标题派生、不限长，`payload.section_id` 与 `children[].section_id` 双双回带。

**实测坐实**（2026-10-09 本机，InMemoryTransport 真实 server 往返，与 smoke 测试同路）：1 父节 + 10 个 6000 码位标题行子节的合法文档（180,239 字节，上限内），`section(section_line=1, depth=1)` 修复前响应 **361,263 字节 = 40 KB 闸的 8.8 倍**（台账复审记录 379,590，同量级，差异在填充字符）。字节构成：`children[].title` 10 × 18 KB ≈ 180 KB，`children[].section_id` 10 × 18 KB ≈ 180 KB——**id 占一半，是台账点名三处之外的第四个漏网字段**，只修 title 降不进闸内。

**为什么 9 月底提过却丢了**：本条是 2026-09-26 首轮对抗审查 P1-3 的静默丢失修复——同批 P1-1（40 KB 闸）/P1-2（hint 带戳）均当批修结清，唯本条在 593a2a6..a583c4e 的 94 个提交（含 12 个 sectionReader 提交）中无任何处置踪迹，全仓也无记档。教训侧写：审查发现若没有当场落成代码或台账条目，就会蒸发；本条由 2026-10-08 增量复审重新立案才捡回来。

## 2. 修法（与常量取值）

| 处 | 修法 | 闸值（src/config.ts） |
| :--- | :--- | :--- |
| `children[].title`（sectionReader） | 过 `metaTitle()` = `truncateHeading(t, sectionMetaTitleChars)`，带 ATX 井号的形态不变 | `sectionMetaTitleChars: 200` |
| breadcrumb 把手 `title`（sectionReader） | 同上（纯标题文本形态不变） | 同上 |
| `section_path`（sectionReader） | 组件逐一过 `metaTitle()`，拼接后整链再过 `truncateHeading(s, sectionPathMaxChars)` 双保险 | `sectionPathMaxChars: 2_000` |
| `section_id` slug 段（sectionIndexer.slugify） | 截到 `sectionIdSlugMaxChars` 码位，**不带标记**——id 只作交叉引用不作入口，同前缀撞名由既有同名去重后缀（-2/-3…）保唯一 | `sectionIdSlugMaxChars: 120` |
| notice/error 里回声的节标题（router：`headingLabel`、查无/多解/坐标不符/sfl 落出与落子节五处文案） | 统一过 `echoTitle()` = 同一把 `sectionMetaTitleChars` 尺 | 同上 |
| 查无信封 `payload.requested`（router） | 入参 heading 回声同样过 `echoTitle()`——调用方入参不受文件上限约束，与 search query 码位上限同族思路 | 同上 |

取值理由：元数据是**导航标签**不是内容本体（标题全文在 content 与大纲里都在），200 与 `searchHitLineChars` 同尺；截断后同前缀撞名由同响应里的 `line` 消歧（children/breadcrumb 都带行号）。`sectionPathMaxChars` 在正常嵌套下不可达（组件已各 200 封顶、标题级别 ≤6 ⇒ 链长 ≲1300），它是组件限长将来上调时的整链保险。

**截断标记同族化**（outlineRender）：`LINE_TRUNC_MARK` 原是写死 2000 的单闸常量，现参数化为 `truncMark(limit)`（后缀数字就是实际闸值，诚实可见），并新增 `stripTruncMark()`——按「`...(超 ` + 全数字 + ` 字符已截)`」形剥任意闸值的同族尾巴，数字段非全数字或不在末尾一律不动（真标题恰好撞标记格式时原样优先，与裁定 27「先原样对、全落空才剥」同族保护）。router 的 `headingForms` / `nodeForms` 改走 `stripTruncMark`，于是**截断形态抄回 `heading` 的链路是：剥同族标记 → 裁定 24 第三级前缀匹配命中 → 多解时 `section_line` 严格就近消歧**，入口兼容性实测见 §3。

## 3. 前后对比与验收证据

| 指标 | 修复前 | 修复后 |
| :--- | :--- | :--- |
| 复现用例响应字节（10×6000 码位标题，depth=1） | 361,263（8.8× 闸） | **11,261（0.27× 闸）** |
| `children[0].title` 码位 | 6000（原文直出无标记） | 215（200 + `...(超 200 字符已截)` 可见标记） |
| `children[0].section_id` 码位 | 6003 | 126 |

复现脚本：`.tmp/repro-p1-11.ts`（本机工作树，.tmp 不入库；同用例已固化为自动化测试，见下）。

自动化钉子（`npm test` 全绿，34 文件 503 通过 / 4 跳过，2026-10-09 工作区状态）：

- `tests/integration/section-meta-budget.test.ts`（新增，真实 server 往返）：①复现固化——整次响应 ≤ `outlineWindowMaxBytes`（40 KB 同一把尺）、children 标题/section_id 逐一上限断言 + 截断标记可见；②`section_path` 组件与整链双闸、breadcrumb 父把手截断；③**截断标题回传定位实测**——children[].title（含 `##` 与标记）与 breadcrumb.title（纯文本 + 标记）原样抄回 `heading` 均精确直达（十个标题前 200 码位完全相同的最坏情形，靠 `section_line` 严格消歧）；④多解失败信封的候选标题与 `requested` 回声限长；⑤正常短标题文档逐字保真回归。
- `tests/unit/outlineRender.test.ts`：`truncateHeading` 参数化闸值 + `stripTruncMark` 剥尾矩阵（非数字/空数字/不在末尾拒剥）。
- `tests/unit/sectionIndexer.test.ts`：slug 段限长按码位切（astral 不腰斩）、同前缀撞名去重后缀保唯一。
- 存量回归：`hint-replay`（hint 全族回放）、`ruling24-locator`、`titleFidelity`、`sectionReader` 等全绿——截断不破既有定位契约。

**性能守卫**（2026-10-09 本机）：`npm run check` 11/11 全绿。`check:perf` 冷启动耗时 5 项全绿；稳态项的均值四轮均在限内（section_chunk_hot 四轮 mean 0.108/0.281/0.363/0.108，rme 超 5% 时按守卫自身规则「本轮数不可信」），但 `section_chunk_hot` / `section_heading_hot` 的样本离散度 rme 反复超 5% 判噪。**对照实验**：`git worktree` 起纯净 HEAD（38df7f6，不含本条改动）同机同刻跑同一守卫，同样两项同样判噪（section_chunk_hot rme ±14.65%）——判红与本条实现无关，是本机多路并行会话 CPU 争抢所致（当时 node 进程约 20 个、负载约 47%）。本条在热路径上的新增开销是 children/breadcrumb/section_path 的 O(标题长) 字符串截断，与既有 outline 行截断同族，无新增 IO 与解析。机器空闲后应重跑一次确认复绿。

## 4. 文件清单

| 文件 | 改了什么 |
| :--- | :--- |
| `src/config.ts` | 新增 `sectionMetaTitleChars: 200` / `sectionPathMaxChars: 2_000` / `sectionIdSlugMaxChars: 120` 三常量（含取值注释） |
| `src/pipeline/outlineRender.ts` | `LINE_TRUNC_MARK` 参数化为 `truncMark(limit)`（常量形态保留）；新增 `stripTruncMark()`；`truncateHeading` 加 `limit` 参数（默认仍走大纲行闸） |
| `src/pipeline/sectionReader.ts` | 新增 `metaTitle()`；children[].title / breadcrumb title / section_path（组件+整链）三处过闸 |
| `src/pipeline/sectionIndexer.ts` | `slugify` 输出按 `sectionIdSlugMaxChars` 码位截断 |
| `src/router.ts` | `headingForms`/`nodeForms` 剥尾换 `stripTruncMark`（任意闸值同族）；新增 `echoTitle()`，查无/多解/坐标不符/sfl 两处的节标题回声与查无信封 `requested` 回声限长 |
| `src/server.ts` | section 工具描述补一句元数据限长口径（932 码元 / 1992 字节，在 1500/2048 双闸内） |
| `tests/integration/section-meta-budget.test.ts` | 新增（上表 5 条） |
| `tests/unit/outlineRender.test.ts` / `tests/unit/sectionIndexer.test.ts` | 各补一条 describe |
| `docs/prd/…PRD….md` | v1.41 版本行 + §3.1.2 描述快照 + §3.4 要点 + 第六部分反模式 9 判定口径（**「预算闸覆盖响应内所有可变长字段」**——乘积维度/旁路维度不许漏网） |
| `docs/design/20260914_DESIGN_M1骨架.md` | §5.1 slug 算法补 2026-10-09 限长一步 |

## 5. 残余风险（如实登记，不随本条）

- **`children[]` 条目数维度仍无闸**：单节直下几千个短标题子节时，即使每条标题 ≤200 码位，条目数 × 条目开销仍可越过 40 KB（breadcrumb 早有「只回邻位 + 总数、绝不枚举」裁定，children 是全枚举）。本条按立案范围只修字段长维度；条目数维度的处置（封顶/分页/省略策略）涉及 wire 设计取舍，建议另立台账条目裁定。反模式 9 补写的判定口径正是为了让审查能抓到这一类。
- **`heading` 入参本身无 zod 上限**：查无路径的回声已限长（`requested`、候选清单），成功路径不回声入参；残余面是调用方自发超长 heading 的匹配成本（线性扫描，非响应膨胀），不紧急。
