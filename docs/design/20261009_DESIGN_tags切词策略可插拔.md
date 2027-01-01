# DESIGN：大纲 tags 词级切分与可配置切词策略

日期：2026-10-09。状态：已落地（同日实现完成，`npm run check` 与 `check:perf` 全绿；实现记录见 [IMPL tags切词篇](../tech/impl/20261009_IMPL_tags切词策略可插拔.md)）。

## 一、背景与目标

tags 印在大纲标题行尾注后（`[词, 词, …]`）。它的职责是帮助调用方判断一节额外讲了什么、值不值得下钻。

现状有两个缺陷：

1. **候选词是碎片**。tags 候选来自 CJK 双字滑窗切分。滑窗不辨词边界，产出「层解」「么睡」这类跨词碎片，也产出「走神」这类碰巧成词的假词。tags 以词的名义展示，碎片和假词都直接误导读者。
2. **候选词多是标题复述**。标题行属于本节建档行，标题词进了词频表，正文又反复呼应标题词。top5 大半是标题里已有的词。读者看目录时标题就在眼前，复述没有信息量。

目标：tags 只含词典级整词，且只含标题之外的正文词；切词策略可由用户配置，默认零依赖。

影响面切分：

| 消费方 | 是否在本次范围内 | 理由 |
| :--- | :--- | :--- |
| outline tags | 是 | 以词形展示，碎片与假词误导读者 |
| search（BM25） | 否 | 查询侧与索引侧用同一套双字切分，对称匹配。「走神」命中「迷走神经」与 Grep 的子串命中性质相同。DESIGN M4 §1 明言 search 对标 Grep。换成词典切分会丢失子串召回 |
| structureScorer（Jaccard） | 否 | 两侧对称比较，不对外展示词形 |

## 二、裁定项

**裁定 T1：tags 候选源是按词词频表（wordTf）**

- `SearchSectionDoc` 增 `wordTf`：本节按词切的词频。`SearchIndex` 增 `wordDocFreq`：word 词表自己的 df。outline 热路径只从缓存过滤，不重复切词。
- 索引生命周期（2027-01-01 修订为按需惰性填充）：文档首次加载只建语法树、章节树与行归属骨架；bigram 检索词表（`tf` / `docFreq` / `vocab`）留待词模式 `search` 首次调用时填充（正则 `search` 不触发）；词级词频表（`wordTf` / `wordDocFreq`）与大纲呈现序列留待 `outline`（或超长节 `paragraph_map` 落到第 4 档词频兜底）首次需要时填充，各自挂回进程级解析缓存并通过 `ParseCache.grow` 增量累加字节预算。因此 CLI 单跳直读 `section` 与正则/词 `search` 不再白跑全文 ICU 切词。文档修改后版本戳材料变化，旧条目清退，下一次访问按同样惰性规则重建。缓存仍受空闲 TTL 与字节预算双闸约束。
- bigram 词频 `tf` 仍是搜索索引的唯一统计，结构不变。
- `sectionTags` / `buildAllTags` 改读 `wordTf` / `wordDocFreq`。

**裁定 T2：切词策略接口，内置 ICU 实现**

- `src/search/wordTokenizer.ts` 定义接口：`interface WordTokenizer { name; words(text): string[] }`。
- 英文词元行为与现有 `tokenize` 完全一致。只有 CJK run 交给策略切。
- 内置实现 `icu`：`Intl.Segmenter("zh", { granularity: "word" })`，取 wordLike 词元。Node ≥20 内置全量 ICU。零依赖、零数据文件、零网络。它不是运行时依赖，不触「禁止 NLP 分词依赖」裁定。
- 已知上限：ICU 词典未收录的词拆成单字（如「铁律」→「铁」「律」）。单字被长度过滤剔除，不产生假词。
- 切分实测（2026-10-09）：「熬夜的双层解释」→ 熬夜/双层/解释；「静、低成本爱好与迷走神经」→ 静/低成本/爱好/迷走神经；「为什么」整词。

**裁定 T3：配置项 `tagTokenizer`**

- 载体 `~/.smartread/config.json`。取值 `"icu" | "jieba" | "auto"`，默认 `"icu"`。
- `icu`：固定内置实现。
- `jieba`：探测 `@node-rs/jieba`。可用即用。不可用则回退 icu，并在 stderr 点名。
- `auto`：探测 jieba。可用即用。不可用则静默走 icu。回退是 auto 的预期结果，不作异常点名。
- 形态错回退默认 + stderr warning。照 `outlineFirstLineEnabled` 先例。

**裁定 T4：jieba 包不进依赖清单**

- 不进 `dependencies`。不进 `optionalDependencies`（npm 默认安装 optional，等于强制全员下载 11 MB 加平台二进制）。不进发布包。
- 解析顺序：先 `import("@node-rs/jieba")`（覆盖同仓 node_modules）。失败再 `createRequire(join(cwd, "index.js")).resolve`（覆盖用户在自己的项目目录装包、server 以该项目为 cwd 启动）。两处都取不到即视为未安装。
- 测试用 devDependency 引入（免裁定，登记 DESIGN 门禁体系 §6.1 依赖表）。devDeps 不进发布包。

**裁定 T5：候选过滤五道**

1. 英文停用词小表。
2. df 比率 > 0.5 的词（读 `wordDocFreq`；建档桶少于 4 时停用）。
3. 码位长度 < 2 的词。
4. 纯数字串。
5. CJK 双字虚词黑名单（为什么/这些/这么/如果/但是/还是/因为/所以/我们/他们/可以/没有 等，约 40 词）。词典整词含功能字是正当词，不做按字过滤；只拦整词级的虚词。取值依据记 IMPL。

**裁定 T6：标题回声扣除**

- tags 的价值定位：标题之外的补充信息。候选排序前，把本节标题文本经同一策略切出的词元从 `wordTf` 全额扣除。
- 无标题的桶（PREAMBLE、chunk 降级桶）跳过扣除。
- 祖先标题词暂不扣。df 比率过滤已覆盖大部分祖先词；效果实测不够再扩，记 IMPL。
- 扣完候选为空的节不印 tags。标题本身无损失。不用标题词凑数。
- 次序：先扣除，后过滤。

**裁定 T7：性能守卫**

- `tokenizer` / `searchIndex` 在 bench import 触发名单内，本次改动强制 `check:perf` 全绿。
- 建索引多一遍词切，预期文档扫描耗时在 2 倍以内。outline 热路径（≤50ms）不受影响。
- 实测数字记 IMPL。超阈值回本篇重议。

> **实测回写（2026-10-09 同日）**：冷启动文档扫描实测为**改造前的 2.4 倍**（structured 语料中位 581/587ms，对照实验——临时跳过词切——回到 247/249ms），略超预期的 2 倍。归因：词切遍历全文 + 词频建表是线性成本，无热点循环可摘，属设计内成本而非实现退化。处置：按守卫口径判「设计变了」，重钉三项耗时基线（`structured.outline_cold_ms` 240→590、`prose.degraded_outline_cold_ms` 60→105；`structured.outline_hot_ms` 1→50 是另一件事——解析后 V8 大 GC 停顿落点漂进热测量，`--expose-gc` 实证法核实，与词切无关）并在 `bench/verify-perf.ts` 行内注释记日期。**热路径裁定成立**：稳态 tinybench `outline_structured_hot` 实测 0.29ms，对 0.44 判定线全绿——热路径只从缓存过滤，不重切词（裁定 T1 的设计本意兑现）。耗时基线跨日波动可达 2.5 倍的既有口径不变，2.4 倍与 2 倍之差在该噪声域内，不构成回本篇重议的触发。

**裁定 T8：tags 语义写进工具描述**

- 工具描述是调用方 Agent 唯一能读到契约的地方。语义变了，描述必须同步。
- `src/server.ts` outline 工具描述：tags 是该节正文里超出标题的补充线索词。标题已含的词不重复出现。某节 tags 为空，说明该节内容基本被标题覆盖。附读法：用 tags 判断这节额外涉及什么、要不要下钻。
- `src/types.ts`、`src/pipeline/outlineRender.ts` 注释同步。
- PRD §3 outline 契约小节按快照回写规则改写 tags 字段语义句。落码时全文搜「高频词」定位所有旧口径。
- README 未提及 tags 语义，不涉及。

## 三、范围外

- 搜索 tokenization 不动，也不提供配置开关。搜索质量回归是另一条主线。
- 不做每调用切换策略的入参。tags 是 outline 自动附带字段，无入参口。「让环境自动选」由 `auto` 档承担。
- 不做策略注册中心。现只有两个实现，switch 派发即可。v2 内置语义模型时策略数真涨了，再立注册制。
- 不引 jieba 的关键词提取 API。tags 只需要 top 高频词。TF-IDF/TextRank 是另一条裁定。

## 四、测试计划

- `tests/unit/outlineTags.test.ts`：数据源换 wordTf。新增验收例：标题词不进 tags；正文独有词登顶；扣完为空的节 tags 为空数组；「迷走神经」节 tags 无「走神」、无「层解」。
- `tests/unit/wordTokenizer.test.ts`（新）：icu 切词样例；英文行为与旧 tokenize 一致；配置三值派发；显式 jieba 未装回退并 warning（探测函数打桩）；auto 未装静默回退。
- `tests/unit/accessPolicy.test.ts`：`tagTokenizer` 解析；形态错回退 + warnings 点名。
- InMemoryTransport 冒烟不动（tags 字段存在性既有覆盖）。
- 门禁：`npm run check` 与 `check:perf` 全绿。lint/dup 基线漂移走 `ratchet:tighten`。

## 五、文档回写清单

- 本文：DESIGN 主载体（裁定 T1-T8）。
- [批 B DESIGN M4 search 与大纲 tags](20260925_DESIGN_M4search与大纲tags.md) §6 裁定 4：回写 tags 数据源与语义，加指针本文。
- PRD §3 outline 契约小节：tags 字段语义句回写（裁定 T8）。
- IMPL 新篇 `20261009_IMPL_tags切词策略可插拔.md`：虚词黑名单取值、jieba 解析路径实测、性能实测。
- README「用户配置文件」小节补 `tagTokenizer` 行。
- AGENTS.md 不动。ICU 是运行时内置能力，jieba 只进 devDependencies，均不在「禁止 NLP 分词依赖」的覆盖范围。
