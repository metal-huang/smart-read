# IMPL · 批 B：search 三层检索与大纲 tags

> 日期：2026-09-26 · 方案与四条裁定见 [DESIGN M4 search 与大纲 tags](../../design/20260925_DESIGN_M4search与大纲tags.md)（PRD v1.22 契约先行、v1.24 代码追平）
> 本篇只记实现裁定、校准值、踩坑与实测数字；契约条文不回抄。

## 1. 文件清单

| 文件 | 改了什么 |
| :--- | :--- |
| `src/search/bm25.ts` | BM25 打分器 + Levenshtein fuzzy 词扩展（纯函数，无状态） |
| `src/search/searchIndex.ts` | 按节建档的 SearchIndex（含 source/lineStarts 引用）与三层查询管线 |
| `src/search/hitFormat.ts` | grep 式命中清单渲染（锚点 run-length 分组、context 行、200 码位截） |
| `src/search/outlineTags.ts` | 大纲 tags 提取（五道过滤 + 同频决胜） |
| `src/search/text.ts` | `takeChars`（按码位截断加 …，与既有呈现同尺） |
| `src/search/tokenizer.ts` | 导出 `CJK_RUN` 供索引拆 unigram |
| `src/config.ts` | 新增 `searchHitLineChars: 200`（替换无人消费的 `searchContextChars`）、`searchMaxHits: 100`、`searchResponseMaxBytes: 40_960`、`searchTagsMax: 5`、`searchTagChars: 20` |
| `src/session/parseCache.ts` | `parsedWeight` 第三参改 `IndexWeight` 对象（`{termEntries, lines, vocabSize}` 分账记账，返修后签名见 §7） |
| `src/pipeline/outlineRender.ts` | `OutlineEntry` 加 `tags`，`outlineLine` 尾注后渲染 `[a, b]`（空表不印）；`renderOutline` 加可选 `tagsBySection` |
| `src/router.ts` | `buildParsedDoc`（本文件的模块内函数）随解析建 SearchIndex；`handleSearch` 实装：limit/context 钳上限、三层检索、迭代字节回校（§7）、空命中 hints/notice、截断 notice |
| `src/envelope.ts` | 新增 `sectionLineHint`（`section(line=<命中行>)` 下钻闭环的提示串） |
| `src/types.ts` | `SearchArgs` 加 `limit`/`context`；payload 类型补 search 形状 |
| `src/server.ts` | search 描述定形为 grep 式最终形态（先行提交 b30d0c9） |
| `bench/verify-perf.ts` | 首窗两条基线按设计变更重标（见 §5） |
| `tests/unit/` | searchBm25 / searchIndex / hitFormat / outlineTags 共 48 条（随 8af6675）；返修后五文件共 61 条（+tokenizer 新档 6 条，见 §7）；outlineRender/parseCache/sessionManager 接线断言 |
| `tests/helpers/csv.ts` | `OUTLINE_LINE` 加可选 tags 段 `(?: \[(?<tags>[^\]]*)\])?$`——`[^\]]` 收紧防 tags 段贪吃标题里的 `{...} [...]` |

## 2. 实现裁定

1. **行归属：一行的属主是包含它的最深的节**。Markdown 无显式闭合，子节的尾部内容（到下个标题前）归该子节而非父节——单测首版按"trailing 归父节"写错，对 mdast 区间实际语义修正。首标题前的散行归 `PREAMBLE_DOC_ID=""` 桶：可搜索、无锚点可印。
2. **索引随解析缓存建**：tags 与 search 共用一份索引（裁定 4"一次建好两边用"），故 `buildSearchIndex` 进 `buildParsedDoc` 而非首次 search 时懒建；索引项数进 `parsedWeight` 记账（×60，量级与节点/文本账同估）。
3. **CJK unigram 进索引**：tokenizer 产出 bigram，索引再把 CJK 串拆 unigram 一并计入。单字查询（"装"）由此有真实 tf/df；单字几乎遍布各节 ⇒ df 高 ⇒ idf 低 ⇒ 天然降权，不需要特判。
4. **BM25 取值**：k1=1.2（Lucene 9+/ES 8.x 默认）、b=0（单文档内节长差异是结构特征不是噪声，不惩罚长节）；idf 用 Lucene 式 `ln(1+(N-df+0.5)/(df+0.5))`，恒正、无需负值钳。
5. **fuzzy 只在 BM25 全文档零命中时触发，整层标 `fuzzy` 不与 BM25 混合**（裁定 3：混合打分会让 `score_method` 失去意义）。编辑距离校准：≤4 码位 1 编辑、更长 2 编辑；首码位必须相同（剪掉九成候选）；词长 <2 不扩展；每词候选 cap 10。⚠ 2026-09-27 裁定②起 **CJK 词不扩展**（闸门收口在 `fuzzyExpandable`），上述校准自此只对 ASCII 词生效，见 §9。
6. **渲染紧凑三配套落地细节**：命中行 `行号 方式: 原文`（200 码位截加 …）；锚点 `## 标题 {起-止}` 只在节变化处印一行（run-length 分组，与 grep 多文件分组同理）；context 行 `行号-原文`，跳过已印行与命中行（命中行的 context 邻行互相是对方的 context，不去重会印两遍）。双闸按"一条命中及其上下文"为**交付单元**、首单元无条件交付（哪怕它自己就超闸——给不出一条比超闸更糟）。⚠ 2026-10-04 改判：**首单元同样过闸**（旧口径实测 59KB 顶穿 40KB 承诺），新口径为首单元锚点+命中行必保、context 行按预算裁，见 [IMPL P4 中点入场与 search 闸修复 §3](20261004_IMPL_P4中点入场与search闸修复.md)。
7. **tags 五道过滤**：①英文功能词小表；②df 比率 > 0.5（桶 ≥4 才启用，桶少比率失真）；③码位 <2；④纯数字串；⑤含 CJK 功能字的 bigram（只收虚字/代词/助词，能愿/数词不收——"会议"/"三层"是正当标签）。同频决胜：df 降序 → 码元字典序（确定性）。**已知上限**：两个内容字组成的跨界 bigram（"台总"类）无分词器无法消除，仓禁重型 NLP 依赖，接受。
8. **handleSearch 字节回校复用大纲同款式**：reserve = 整次响应 − results 文本字节，先按 `searchResponseMaxBytes − reserve` 截 results，再整响应回校；limit 一律钳到 `searchMaxHits` 再检索。空命中 → hints 给 outlineHint + notice 建议换词，不报错（in-band 原则）。⚠ "两段式"在截断翻转带不收敛（翻转新增的 hint/notice 未进 reserve，实测可超闸），2026-09-26 返修改为**迭代回校**，search 与 outline 同步，见 §7.1 第 2 条。
9. **`searchContextChars` 更名为 `searchHitLineChars`**：旧常量自 M1 快照登记后无人消费（占位时期的"前后文 200 字符"设想），裁定 2 改判后它的位置变成"每行原文 200 字符截"，更名对齐语义；旧名只存在于 M1 DESIGN 快照，不改快照。

## 3. 降级路径

- 降级（无标题）文档：散行归 PREAMBLE 桶照常可搜，命中行不印锚点（裁定 2：不硬凑）。
- 二进制/超限/不存在文件：走既有读文件降级链，search 不新增异常面；`session_id`/`path` 解析失败照常 in-band 错误响应。
- 空命中、fuzzy 零扩展、查询全功能词：均返回 `total_hits: 0` + hints，不抛。

## 4. 测试

- 单元 61 条（searchBm25 11 / outlineTags 12 / hitFormat 15 / searchIndex 17 / tokenizer 6，2026-09-26 返修后实测）+ 接线处断言；全量套件 `npm test` 现查。
- 集成端到端（AC-4）见 §6。

## 5. 性能基线重标（设计变更，非实现退化）

tags 进大纲行使首窗变大，守卫确定性检查项按既有协议重标（2026-09-26 实测，工作区=本批接线态）：

| 指标 | 旧水位→阈值 | 新水位→阈值 |
| :--- | :--- | :--- |
| `structured.first_window_body_tokens` | 3460 → 3600 | 5887 → 6200 |
| `structured.first_window_response_bytes` | 10513 → 12000 | 15829 → 17000（离 40960 硬顶仍有 2.5 倍余量） |

占比类指标（`first_window_ratio_pct` ≤1.5%、`full_outline_ratio_pct` ≤5%）未触发，首窗仍 1 窗交付完整骨架。

**耗时类检查项重钉与噪声甄别**（2026-09-26，工作区=本批完成态）：

- `structured.outline_cold_ms` 基线 226 → **310**（实测中位 308/309/317 三轮）：+82ms 是 `buildSearchIndex` 全文取词——剖面：tokenize 19ms、unigram 展开 10ms、tf 记账 28ms、其余为建档/哈希（1040 节语料，71,439 个词项条目；当时两参记账口径下 ParsedDoc 权重 5.9MB——那是**整份 ParsedDoc 的记账权重**（mdast 树 + 原文 + 索引），不是索引本身的重量，且旧口径低估了索引账（返修改三账分记，见 §7.2）；远未及 64MB 缓存预算，无挤兑）。裁定 4"索引随解析一次建好两边用"的设计成本，非实现退化。
- `section_chunk_hot` / `section_heading_hot` 的 rme 离散判红（±19~54%）：**环境噪声，已用 worktree 对照排除实现嫌疑**——同机同负载下批 B 前代码（4005204）同一项 rme 同样超 5%（8.36%），且新旧 p75 同为 ~0.25-0.34ms，只有长尾尖峰差异。当时机上有 ComfyUI python 工作负载在跑；rme 闸的设计就是拒绝不可信样本，机器空闲后应复测确认，不为它松闸或重钉基线。

## 6. 端到端（AC-4）

`tests/integration/search-actions.test.ts` 9 条：中英命中与锚点分组、200 码位截断、limit/context、120 命中钳 100 条且 `total_hits` 如实、fuzzy 整层标注、空命中建议不报错、降级文档无锚点、tags 上大纲行、`section(line=<命中行>)` 下钻闭环。跑 `npm test` 现查。

## 7. 五路对抗审查返修（2026-09-26）

批 B 落地后按裁定 24 先例派五路只读子 Agent 做对抗审查（实现正确性 / 测试盲区 / 契约一致 / 性能内存 / 边界输入），命中高/中 6 项、低 6 项，本批全修或记档；2 项留产品裁定（§7.3）。集成回归 +7 条（`search-actions.test.ts` 共 16 条），单元 +13 条（五文件 48 → 61）。

### 7.1 高/中：已修

1. **context 无上限可击穿 40 KB 整响应闸**（三路独立命中，审查实测响应 105-157KB）：新增 `searchMaxContext: 50`，router 与 limit 同款只往下钳，超上限不报错。
2. **字节回校在截断翻转带不收敛**：pass1 未截断时 hint/notice 按"未截断集"生成，截断后翻转成更长的一套（约 +110B）却未进 reserve——审查实测交付 41046B 超闸。search 与 outline 同步改**迭代回校**（至多 3 轮，每轮按当前响应包装实算 reserve，收敛即出）。配套：`envelope.ts` 拆 `buildEnvelope`（纯构造函数）与 `recordEnvelopeMetric`，回校路径只在最终响应包装记一次遥测（消除"先记被丢弃响应包装、再记最终响应包装"的双记）；outline 顺补 `truncated` 透传（存量缺口：此前恒 false）。
3. **tokenizer 非 BMP 字符切半**：CJK 滑窗按 UTF-16 码元走，`𠀀` 类代理对被切成孤儿 surrogate 且漏进大纲 tags。滑窗改 `Array.from` 按码位；索引侧新导出 `tokenizeForIndex`（bigram + 每字一次 unigram），顺带消除"unigram tf 同一字位双计"（tf 注水导致单字相关度虚高）。
4. **query 回声不入闸**：payload 逐字回带 query，一个 100KB 查询能把响应顶到 300KB。新增 `searchQueryMaxChars: 1000`，zod `.max()` + JSON schema `maxLength` 双卡口——超限是**用法错误 -32602**（协议层拒），不走业务响应包装。
5. **PREAMBLE/frontmatter 命中的下钻 hint 指死路**：首标题前散行归 PREAMBLE 桶（无属主节），`section(line=<那行>)` 必然失败。hint 改指首个有属主节的命中；命中全在 PREAMBLE 时改给 outlineHint。server 描述同步补"首标题前散行无节可落除外"。
6. **空查询 notice 谎称"拼写变体兜底已自动试过"**：查询零可检索词（全标点/空白）时兜底根本没跑。按 tokenize 是否零词分两套措辞。

### 7.2 低：已修

- 截断时闸外命中仍白算白渲染 context → `hitLines` 一律 `slice(0, maxHits)`（字节闸仍是最终边界，见 hitFormat 注释）。
- search 锚点标题此前不限长（大纲早就有 2000 码位截）→ outlineRender 导出 `truncateHeading`，两处共用同一把尺。
- `parsedWeight` 索引账低估 11-42%（审查按真实堆占用反推）→ 改三账分记：`termEntries ×60 + lines ×56（属主行映射）+ vocabSize ×120（vocab 与 docFreq 各持一份词串）`，签名从第三参标量改 `IndexWeight` 对象。
- `tests/helpers/csv.ts` 注释声明补已知反例（tags 段正则对"标题自带 `[...]`"的边界）；README 三处陈旧同步（占位措辞、工具表、未交付表）。

### 7.3 留产品裁定（未改代码，等拍板）

1. ~~**frontmatter 是否参与检索**~~ **已裁定（2026-09-27 开发者拍板）**：维持可搜；配套协议——search 印出的行号恒为有效定位凭据，section 直读首标题前文头零散行原文（不造伪节抽象，`section_id`/`section_path` 可空）。方案与否决项见 DESIGN M4 search 裁定 5，实现见 §8。
2. ~~**CJK fuzzy 语义**~~ **已裁定（2026-09-27 开发者拍板，选项 c）**：CJK 词不进 fuzzy，编辑距离兜底只留 ASCII；否决 (b) unigram 语素召回（更宽更泛、与定位职责有张力，且对"界湖"类 case 并不更准）。实现见 §9。

### 7.4 只记档的行为边界（审查命中，裁定不改）

- **EOF 幽灵行**：末行**有**换行时 `lineStarts` 多出一空行坐标（`buildLineStarts("a\nb\n")=[0,2,4]`、无尾换行则无——2026-09-27 复审实测更正，原记档"无换行时"方向写反），搜索可命中"末行+1"的空行（带 context 时印出空行、查无消息的"全文 N 行"含幽灵行）。影响仅限显示，不改；POSIX 文件普遍以换行结尾，触发面比原记档更常见。
- **空节稀释 idf**：空节也进 df 记账——与 b=0 同款立场（节长/空节是结构特征不是噪声），不改。
- **组合字符（e + ́）按码位切半**：与 200 码位截断同尺，能接受，不改。
- **跨节 context 印在上节锚点下**：context 行不带锚点归属（grep 同款），不为此重印锚点。

## 8. 追补裁定落地：文头零散行读取通路（2026-09-27，裁定 5）

frontmatter 维持可搜的配套协议：**search 印出的行号恒为有效定位凭据**。行号落在首标题前文头零散行时 `section(line=N)` 直读该区域原文，不再吃查无响应包装（[DESIGN 定位定位凭据改判](../../design/20260925_DESIGN_章节定位把手改判.md) §3.3 的"查无"定义同步收窄，已回改原文）。

| 文件 | 改了什么 |
| :--- | :--- |
| `src/pipeline/sectionReader.ts` | `ReadSectionPayload.section_id`/`section_path` 改可空（wire 破坏性变更，v1 未发布不留兼容层）；新增 `readPreamble`：`sliceLines(1, 首标题行-1)` + `truncateAtBudget` 复用预算截断与 `content_offset` 续读，children/breadcrumb 恒空 |
| `src/router.ts` | `handleSection` 加文头零散行分支：仅在**纯行号定位**（不带 heading）且 `1 ≤ line ≤ 首标题行-1` 时进入——带 heading 时 line 退回顾有的校验角色；`upto` 自证（不符报真实范围照读）、`document_id` 漂移 notice 复用现有措辞；**不进已读列表、不动焦点**（它不是章节）；hint 指第一个真节继续往后读。`handleSearch` hint 拆掉审查返修里的 PREAMBLE 岔路，恒指首个命中 |
| `src/server.ts` | section 描述补文头零散行行为（`section_id`/`section_path` 为 null 的语义）；search 描述把"散行命中无节可落除外"改为"下钻返回该区域整体原文" |
| `tests/integration/ruling24-locator.test.ts` | 旧"查无（行号落在首标题之前）"**就是钉旧行为的测试**，改写为直读断言（坐标钉 `[1, 首标题行-1]`、id/路径 null、hint 指第一节）+ upto 自证一条 |
| `tests/integration/search-actions.test.ts` | 两条返修回归改新行为：散行命中 hint 直指首个命中 + 下钻闭环（内容含frontmatter 信息区行、id 为 null） |

判断记录：伪节抽象（保留 id/title/breadcrumb 的完整节形态）被开发者否掉——"别搞额外抽象"；就近吸附（给最近一节 + notice）给的不是 Agent 要的内容（frontmatter 信息区行不在响应里），否。文头零散行**不进大纲、不产锚点**（裁定 19 与批 B 裁定 2 不动）：它是读取通路不是导航条目。套件 380 passed / 1 skipped（2026-09-27 工作区实测）。

## 9. 追补裁定落地：CJK 词不进 fuzzy（2026-09-27，裁定 6）

前提与理由见 DESIGN M4 search 裁定 6（调用方是 Agent、错别字极少；编辑距离对中文既不准确——邻域是另一个词，又救不对位置——拼音错字极少错在首字，首码位闸恰好挡掉）。

| 文件 | 改了什么 |
| :--- | :--- |
| `src/search/bm25.ts` | 新增导出 `fuzzyExpandable`（词长 ≥2 且非 CJK）作唯一闸门，`fuzzyExpand` 与 router 措辞判定共用；`fuzzyExpand` 注释里"CJK 伪近邻"的旧表述移除（那段理由已由裁定 6 整体接管） |
| `src/search/searchIndex.ts` | 头注管线描述补"仅 ASCII 词参与扩展，CJK 零命中即空"（行为在 bm25 层收口，本文件无逻辑改动） |
| `src/router.ts` | 空命中措辞分三套：零词查询 / 有词但无一可扩展（纯 CJK）/ 含可扩展 ASCII 词——没跑过兜底的不得说"拼写变体兜底已自动试过"（措辞诚实性与裁定 24 同款立场） |
| `src/server.ts` | search 工具描述改"英文拼写编辑距离兜底；CJK 词不做模糊扩展，零命中即如实给空" |
| `tests/unit/searchBm25.test.ts` | 原"CJK 可扩展（安装→安置）"用例**翻转**为不扩展断言，补"限琉"↓ |
| `tests/unit/searchIndex.test.ts` | 加"安袉"零命中即空（裁定②前会经 fuzzy 命中"安装"） |
| `tests/integration/search-actions.test.ts` | fuzzy 端到端用例从"限琉"换成英文 "instal"（钉行 5/6、整层 fuzzy），并加"限琉"零命中对照；空查询措辞回归升级为三态 |

行为边界（裁定内）：单字 CJK 查询仍由索引 unigram 承担（BM25 层正常命中，与 fuzzy 无关）；fuzzy 层 method 标注不变。套件测试数现跑现查（本节落地后 searchBm25 12 条 / searchIndex 18 条 / search 集成 16 条，2026-09-27 工作区实测）。
