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
| `src/session/parseCache.ts` | `buildParsedDoc` 随解析建 SearchIndex；`parsedWeight` 加第三参 `indexTermEntries`（×60 记账，旧调用两参不变） |
| `src/pipeline/outlineRender.ts` | `OutlineEntry` 加 `tags`，`outlineLine` 尾注后渲染 `[a, b]`（空表不印）；`renderOutline` 加可选 `tagsBySection` |
| `src/router.ts` | `handleSearch` 实装：limit 钳到 `searchMaxHits`、三层检索、与大纲同款两段字节回校、空命中 hints/notice、截断 notice |
| `src/envelope.ts` | 新增 `sectionLineHint`（`section(line=<命中行>)` 下钻闭环的提示串） |
| `src/types.ts` | `SearchArgs` 加 `limit`/`context`；payload 类型补 search 形状 |
| `src/server.ts` | search 描述定形为 grep 式最终形态（先行提交 b30d0c9） |
| `bench/verify-perf.ts` | 首窗两条基线按设计变更重标（见 §5） |
| `tests/unit/` | bm25 / searchIndex / hitFormat / outlineTags 共 48 条（随 8af6675）；outlineRender/parseCache/sessionManager 接线断言 |
| `tests/helpers/csv.ts` | `OUTLINE_LINE` 加可选 tags 段 `(?: \[(?<tags>[^\]]*)\])?$`——`[^\]]` 收紧防 tags 段贪吃标题里的 `{...} [...]` |

## 2. 实现裁定

1. **行归属：一行的属主是包含它的最深的节**。Markdown 无显式闭合，子节的尾部内容（到下个标题前）归该子节而非父节——单测首版按"trailing 归父节"写错，对 mdast 区间实际语义修正。首标题前的散行归 `PREAMBLE_DOC_ID=""` 桶：可搜索、无锚点可印。
2. **索引随解析缓存建**：tags 与 search 共用一份索引（裁定 4"一次建好两边用"），故 `buildSearchIndex` 进 `buildParsedDoc` 而非首次 search 时懒建；索引项数进 `parsedWeight` 记账（×60，量级与节点/文本账同估）。
3. **CJK unigram 进索引**：tokenizer 产出 bigram，索引再把 CJK 串拆 unigram 一并计入。单字查询（"装"）由此有真实 tf/df；单字几乎遍布各节 ⇒ df 高 ⇒ idf 低 ⇒ 天然降权，不需要特判。
4. **BM25 取值**：k1=1.2（Lucene 9+/ES 8.x 默认）、b=0（单文档内节长差异是结构特征不是噪声，不惩罚长节）；idf 用 Lucene 式 `ln(1+(N-df+0.5)/(df+0.5))`，恒正、无需负值钳。
5. **fuzzy 只在 BM25 全文档零命中时触发，整层标 `fuzzy` 不与 BM25 混合**（裁定 3：混合打分会让 `score_method` 失去意义）。编辑距离校准：≤4 码位 1 编辑、更长 2 编辑；首码位必须相同（剪掉九成候选）；词长 <2 不扩展；每词候选 cap 10。
6. **渲染紧凑三配套落地细节**：命中行 `行号 方式: 原文`（200 码位截加 …）；锚点 `## 标题 {起-止}` 只在节变化处印一行（run-length 分组，与 grep 多文件分组同理）；context 行 `行号-原文`，跳过已印行与命中行（命中行的 context 邻行互相是对方的 context，不去重会印两遍）。双闸按"一条命中及其上下文"为**交付单元**、首单元无条件交付（哪怕它自己就超闸——给不出一条比超闸更糟）。
7. **tags 五道过滤**：①英文功能词小表；②df 比率 > 0.5（桶 ≥4 才启用，桶少比率失真）；③码位 <2；④纯数字串；⑤含 CJK 功能字的 bigram（只收虚字/代词/助词，能愿/数词不收——"会议"/"三层"是正当标签）。同频决胜：df 降序 → 码元字典序（确定性）。**已知上限**：两个内容字组成的跨界 bigram（"台总"类）无分词器无法消除，仓禁重型 NLP 依赖，接受。
8. **handleSearch 字节回校复用大纲两段式**：reserve = 整次响应 − results 文本字节，先按 `searchResponseMaxBytes − reserve` 截 results，再整响应回校一次；limit 一律钳到 `searchMaxHits` 再检索。空命中 → hints 给 outlineHint + notice 建议换词，不报错（in-band 原则）。
9. **`searchContextChars` 更名为 `searchHitLineChars`**：旧常量自 M1 快照登记后无人消费（占位时期的"前后文 200 字符"设想），裁定 2 改判后它的位置变成"每行原文 200 字符截"，更名对齐语义；旧名只存在于 M1 DESIGN 快照，不改快照。

## 3. 降级路径

- 降级（无标题）文档：散行归 PREAMBLE 桶照常可搜，命中行不印锚点（裁定 2：不硬凑）。
- 二进制/超限/不存在文件：走既有读文件降级链，search 不新增异常面；`session_id`/`path` 解析失败照常 in-band 信封。
- 空命中、fuzzy 零扩展、查询全功能词：均返回 `total_hits: 0` + hints，不抛。

## 4. 测试

- 单元 48 条（bm25/searchIndex/hitFormat/outlineTags）+ 接线处断言；`npm test` 全绿（353 passed / 1 skipped，2026-09-26 工作区实测）。
- 集成端到端（AC-4）见 §6。

## 5. 性能基线重标（设计变更，非实现退化）

tags 进大纲行使首窗变大，守卫确定性腿按既有协议重标（2026-09-26 实测，工作区=本批接线态）：

| 指标 | 旧水位→阈值 | 新水位→阈值 |
| :--- | :--- | :--- |
| `structured.first_window_body_tokens` | 3460 → 3600 | 5887 → 6200 |
| `structured.first_window_response_bytes` | 10513 → 12000 | 15829 → 17000（离 40960 硬顶仍有 2.5 倍余量） |

占比类指标（`first_window_ratio_pct` ≤1.5%、`full_outline_ratio_pct` ≤5%）未触发，首窗仍 1 窗交付完整骨架。

**耗时腿重钉与噪声甄别**（2026-09-26，工作区=本批完成态）：

- `structured.outline_cold_ms` 基线 226 → **310**（实测中位 308/309/317 三轮）：+82ms 是 `buildSearchIndex` 全文取词——剖面：tokenize 19ms、unigram 展开 10ms、tf 记账 28ms、其余为建档/哈希（1040 节语料，71,439 个词项条目，索引重 5.9MB，远未及 64MB 缓存预算，无挤兑）。裁定 4"索引随解析一次建好两边用"的设计成本，非实现退化。
- `section_chunk_hot` / `section_heading_hot` 的 rme 离散判红（±19~54%）：**环境噪声，已用 worktree 对照排除实现嫌疑**——同机同负载下批 B 前代码（4005204）同腿 rme 同样超 5%（8.36%），且新旧 p75 同为 ~0.25-0.34ms，只有长尾尖峰差异。当时机上有 ComfyUI python 工作负载在跑；rme 闸的设计就是拒绝不可信样本，机器空闲后应复测确认，不为它松闸或重钉基线。

## 6. 端到端（AC-4）

`tests/integration/search-actions.test.ts` 9 条：中英命中与锚点分组、200 码位截断、limit/context、120 命中钳 100 条且 `total_hits` 如实、fuzzy 整层标注、空命中建议不报错、降级文档无锚点、tags 上大纲行、`section(line=<命中行>)` 下钻闭环。跑 `npm test` 现查。
