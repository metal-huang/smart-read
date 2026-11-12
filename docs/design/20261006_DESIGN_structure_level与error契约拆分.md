# DESIGN：裁定 32 —— 响应包装契约拆分：`structure_level` 与 `error`（2026-10-06）

> 类型：DESIGN（方案与裁定）· 状态：**已拍板（2026-10-06 开发者），已落地（2026-10-07）**
> 关联：内部审查「只读审查发现的契约落后与验收欠账」§一 待裁定 A（本裁定的任务来源与证据原件）、[DESIGN 定位凭据改判](20260925_DESIGN_章节定位把手改判.md) §7（待裁定条本篇结案，原文已回改）、[IMPL 裁定 24](../tech/impl/20260925_IMPL_裁定24定位把手改判.md) §6-1（同源挂账，已标注指向本篇）、内部审查「遥测链路与便利开关的三处缺陷及配套欠账」§三-1（遥测侧留账，随本裁定落地后结清）。
> **已落地（2026-10-07）**，实现记录见 [IMPL 裁定 32](../tech/impl/20261007_IMPL_裁定32响应包装契约拆分.md)：文件清单、破坏性变更清单、踩坑（含 3 条实测踩坑）、校准常量核对、测试策略、门禁实测结果。§6/§7 的参数面与戳分叉改判与本篇一并落地。
> 本文只写"怎么做"的方案与裁定；校准值、逐文件 diff 级清单、踩坑进实现后的 IMPL。

---

## 1. 背景与问题

### 1.1 一个值扛着两个互相矛盾的语义

响应包装的 `mode` 字段（`structured | degraded_summary | plain_text`）按 PRD §4.1 的本义是**降级等级**——描述"这份文档被提取出了多少结构"：Level 2 `plain_text` 限定为「非 Markdown 格式 / 二进制内容 / 空文件 / 解析失败」。

实况（2026-10-06 现查 `src/router.ts`）：同一个值还被硬填进**所有业务失败响应**——

- `businessFailure`（`src/router.ts:93`，`:104` 硬填 `mode: "plain_text"`）：路径解析失败、白名单拒读、非 .md、文件不存在、超限、读取失败、二进制嗅探拒读，**以及**目录续读游标作废（`:412`）、`content_offset` 游标作废（`:907`）、`start_from_line` 出界（`:934`/`:1006`）；
- `unresolvedFailure`（`src/router.ts:120`，`:135` 硬填 `plain_text`）：坐标查无——**此刻文档往往结构完好**，只是调用方给的坐标没对上。

### 1.2 后果：字段在对文档种类做正面断言，而它经常是错的

Agent 读到 `mode: "plain_text"` 的合理推断是"这文件不是 Markdown / 读不了"，于是放弃一份结构完好的文档。这不是推理假设，是实测发生过的：

- 2026-09-26 裁定 24 的冷启动盲测里，被测者真的闪过"这份 PRD 是不是没结构"（[IMPL 裁定 24 §6-1](../tech/impl/20260925_IMPL_裁定24定位把手改判.md) 挂账原文）；
- 该待裁定项挂账自 2026-09-26，此后又长出两个新用况（P4 `start_from_line` 出界、裁定 30 的游标作废响应包装），全部继续谎报 `plain_text`（待裁定 A 原文逐条列点，2026-10-04/10-06 两路只读复核坐实）；
- 遥测侧同源失真：失败响应在遥测里也把档位记成 `plain_text`，"降级文档占比"统计被污染（遥测三处缺陷那份 backlog 的 §三-1，对外那半挂在本裁定）。

### 1.3 候选与拍板

待裁定 A 摆了三条候选：① 失败与否从 `mode` 剥出去；② 给业务失败单立一个 `mode` 值；③ 维持现状、在 PRD 里把谎话合法化（原文即标注**不推荐**——把会误导机器的字段用文档合法化，等于把缺陷变成契约）。

**2026-10-06 开发者拍板：走 ①，并按 §2 的完整形态落地。**

---

## 2. 裁定 32 正文：新契约

### 2.1 原则

`structure_level` **只表达"结构化提取程度"**，失败与否由独立的 `error` 字段表达。两个正交事实不再共用一个字段：一份结构完好的文档可以查询失败（`structure_level: "full"` + `error`），一份读不了的文件如报告档位（`structure_level: "none"`——没提取出任何结构，此时是真话）。

### 2.2 字段语义表

| 字段 | 出现条件 | 取值 | 含义 |
| :--- | :--- | :--- | :--- |
| `structure_level` | **所有响应恒定回带**（成功与失败响应都有） | `"full" \| "paragraphs" \| "none"` | 结构化提取程度。连读即"结构程度：完整 / 只有段落 / 没有"。`full`=章节树可用（原 `structured`）；`paragraphs`=未检测到标题结构、按自然段落分组（原 `degraded_summary`）；`none`=没有任何结构可给（原 `plain_text`） |
| `structure_level_reason` | 仅在 `structure_level ≠ "full"` 时出现 | 一句话 | 解释**为什么没给出章节树**（如"未检测到标题结构，已按段落分组"）。它只解释档位，**不再承载失败原因** |
| `error` | **仅在业务失败响应出现**；成功响应不出现 | 一句话失败原因 | 原失败响应里 `mode_reason` 承载的内容（含查无响应包装的可抄坐标）整体迁入此字段。判定失败的唯一依据是它的**有无**，不再看档位值 |

两条合成规则（拍板结论的直接推论，此处钉死）：

1. **失败响应的 `structure_level` 照实填**（分类见 §3）：已读到文档的失败填该文档的真实档位；没读到文件的失败填 `"none"`——"没有提取出任何结构"是真话。
2. **没读到文件的失败响应里 `structure_level_reason` 不单独出现**——`error` 已经解释了整个响应为什么没有任何东西，再印一条档位解释是同一句话说两遍。已读到文档且档位非 `full` 的失败响应（如降级文档里查无），`structure_level_reason` 照常出现（解释档位成因），与 `error`（解释本次调用为何失败）各管各的。

### 2.3 旧 → 新映射表

| 旧（2026-10-06 前） | 新 | 备注 |
| :--- | :--- | :--- |
| 字段 `mode` | `structure_level` | 改名 + 语义收窄：只表达提取程度，不再兼任成败标记 |
| 字段 `mode_reason` | `structure_level_reason` | 改名 + 出现条件从「mode ≠ structured」改为「structure_level ≠ full」；失败原因迁出 |
| —（不存在） | `error` | 新增；仅失败响应出现 |
| 值 `structured` | `full` | |
| 值 `degraded_summary` | `paragraphs` | |
| 值 `plain_text` | `none` | |
| 成功响应：空 .md 文件 `mode: "plain_text"` | 成功响应 `structure_level: "none"` | 空文件是当前唯一成功路径上的 plain_text 场景；语义本就通（空文件没有任何结构） |
| 失败响应：`mode: "plain_text"` 硬填 + 原因在 `mode_reason` | `error` 载原因 + `structure_level` 按 §3 照实填 | 拆开的核心 |
| 遥测字段 `mode`（`recordEnvelopeMetric` 记 `envelope.mode`） | 遥测键同步改名 `structure_level`，值域 `full/paragraphs/none`；失败响应按实况值记录 | 失败不再谎报 `plain_text`，内部审查「遥测链路与便利开关的三处缺陷及配套欠账」§三-1的留账随落地后结清 |

### 2.4 hint 文案同步

`sectionRetryHint`（查无响应包装里的重试示例，现 `src/envelope.ts:123-125`）的提示词让 Agent "去 `mode_reason` 里抄坐标"——字段改名后坐标的载体是 `error`，这句提示词必须同步改指 `error`，否则 hint 把 Agent 指向一个不存在的字段（违"hint 里的每个值都必须让调用能直接成功"的既有裁定精神）。

### 2.5 兼容性

**直接换名，不做双字段并存期。** 项目未开源、无外部消费者，沿用本仓历次 wire 变更的既定口径（破坏性变更、v1 未发布不留兼容层）。

### 2.6 明确不做

- **不改 .txt 等非 .md 拒读策略**：那是安全闸门 G1 的既有裁定，不在本次范围；非 .md 拒读响应包装按新契约照常是"没读到文件 ⇒ `structure_level: "none"` + `error`"。
- **不改 `error` 之外的响应包装结构**：`payload`、`notices`、`next_actions_hint`、`doc_version`、`token_estimate` 的形状与出现条件一律不动。（2026-11-12 注：该顶层字段后经 E1 改名 `size_bytes`，再改名 `payload_bytes`。本裁定当时不改它的形状与出现条件；现行字段名以 PRD §3.2 为准。）
- **不动协议层 -32602 的边界**：用法错误（zod strict、缺必填）仍走协议层；业务失败仍走 in-band 错误响应。本裁定只改 in-band 错误响应内部的字段形状。
- 不改降级触发条件、不改段落分组行为、不改评分器——档位**判定逻辑**不变，变的只是档位与成败的**表达方式**。

---

## 3. 失败场景分类表（`structure_level` 填什么）

判据一句话：**响应包装发出时服务端手里有没有这份文档的解析产物**。有 ⇒ 填它的真实档位（`indexed.mode` 映射后的值）；没有 ⇒ `none`。

### 3.1 已读到文档 ⇒ 填真实档位（full / paragraphs / none 按实况）

| # | 失败场景 | 构造点（2026-10-06 现查） |
| :--- | :--- | :--- |
| 1 | 坐标查无（行号落在所有节之外且标题无命中） | `unresolvedFailure`，`src/router.ts:120`（调用点 `:986`） |
| 2 | `content_offset` 续读游标作废（戳不符 + 带游标） | `businessFailure`，`src/router.ts:907` |
| 3 | 目录续读游标作废（`outline_from_line` + 戳不符） | `businessFailure`，`src/router.ts:412` |
| 4 | `start_from_line` 落出本节范围 | `businessFailure`，`src/router.ts:1006` |
| 5 | `start_from_line` 落出文头零散行 | `businessFailure`，`src/router.ts:934` |
| 6 | `doc_version` 与当前版本不符（§7 改判后新增的一类，2026-10-07 实施时回填本表） | `businessFailure`，`handleSection` 开头的戳校验 |

这六种失败时文档已解析在手，档位是已知事实，填实况。查无响应包装（#1）尤其重要：它正是冷启动误判的案发场景，今后结构完好的文档查无时回 `structure_level: "full"` + `error`（内含可抄坐标），Agent 不会再把"坐标没对上"读成"文档没结构"。

### 3.2 没读到文件 ⇒ 一律 `none`

| # | 失败场景 | 构造点（2026-10-06 现查） |
| :--- | :--- | :--- |
| 6 | 相对路径解析失败（多根歧义 / 零命中，裁定 29） | `businessFailure`，`src/router.ts:227` |
| 7 | 白名单拒读（路径越界，G1 fail-closed） | `businessFailure`，`src/router.ts:264` |
| 8 | 非 .md / .markdown 扩展名拒读（G1 扩展名闸门） | `businessFailure`，`src/router.ts:271` |
| 9 | 文件不存在或不可访问 | `businessFailure`，`src/router.ts:281` |
| 10 | 超过大小上限（2 MiB，不载入内存即拒） | `businessFailure`，`src/router.ts:293` |
| 11 | 读取失败（读盘异常 / 解码失败） | `businessFailure`，`src/router.ts:320` / `:346` |
| 12 | 二进制嗅探拒读（魔数嗅探，G1） | `businessFailure`，`src/router.ts:355` |

这七种服务端没有、也不该有任何结构信息，填 `none` 是真话而非谎报。`error` 文案复用各闸门现成的理由串（格式闸门 `src/pipeline/formatDetector.ts` 的拒读理由原样可用）。

---

## 4. 影响面清单（实现阶段逐项过）

### 4.1 代码

| 位置 | 改动 |
| :--- | :--- |
| `src/types.ts:4`（`Mode` 类型）、`:70-71`（`Envelope.mode`/`mode_reason`） | 类型与字段改名换值域（`Mode` → `StructureLevel`）；`Envelope` 增可选 `error` |
| `src/envelope.ts:6-42`（`EnvelopeInput`/`buildEnvelope`） | 入参与构造改名；`error` 透传 |
| `src/envelope.ts:46-61`（`recordEnvelopeMetric`） | 遥测键 `mode` → `structure_level`（`src/metrics.ts` 的遥测记录类型同步） |
| `src/envelope.ts:123-125`（`sectionRetryHint`） | 提示词改指 `error`（§2.4） |
| `src/router.ts:93`（`businessFailure`）、`:120`（`unresolvedFailure`） | 两个失败响应构造函数：去掉硬填，§3 分类落地——`businessFailure` 需要拿到"是否已读到文档/真实档位"的信息（已读到的调用点传实况档位，没读到的传 `none`）；`unresolvedFailure` 恒为已读到，传实况 |
| `src/router.ts:164`（空文件档位）、`:519`、`:544`（成功路径 mode 来源） | 值域改名跟进；空 .md 成功响应 → `structure_level: "none"` |
| `src/pipeline/sectionIndexer.ts`（mode 产出） | 产出值换名 |
| `src/pipeline/formatDetector.ts` | 理由串复用为 `error` 文案，闸门行为不动 |

### 4.2 测试

断言 `plain_text` 的 6 个文件 26 处（2026-10-06 现查）：`tests/integration/` 下 `hint-replay`、`doc-identity`、`ruling30-cas-stamp`、`p4-start-from-line`、`m2-actions`、`ruling24-locator`。断言口径沿用既有规矩——**钉机器可读的字段与值，不钉文案**；新增断言面：失败响应必带 `error`、成功响应必不带 `error`、已读到文档的失败带真实档位（查无全绿文档 ⇒ `full`）。

### 4.3 文档回写点（实现阶段同步回写，与代码同 commit）

> 判据按 AGENTS.md §3：以下都是"做法换了 ⇒ 回写原文"，不是状态自述。

| 文档 | 位置（2026-10-06 现查） | 回写内容 |
| :--- | :--- | :--- |
| PRD `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` | §3.2 响应包装示例与字段表（`:193-194`、`:204`）；§4.1 三级降级表（`:293-297`，Level 行与 mode 列）；`:103` mode 非闸门原则；`:308` 业务失败行；§3.1.5 查无条 `:184`（`mode_reason` 提法）；AC 表 `:320`、`:336`、`:338`、`:342`、`:366` | 响应包装示例换三字段；降级表 mode 列换值并注明 Level 2 语义收窄为"没读到/没结构"；查无条的可抄坐标载体改 `error`；AC 断言口径同步。版本链加一行。**DESIGN 阶段不动 PRD**（方案未实施前不改产品定义） |
| `AGENTS.md` | §2 第 6 条（`:16`）「业务失败走 in-band 错误响应（mode + mode_reason）」 | 改为「（error + structure_level 按实况）」并挂本篇指针 |
| `README.md` | `:62`、`:112`、`:126-137` 示例 JSON、`:153-154` 原则句 | 示例与措辞同步换新字段 |
| [DESIGN 定位凭据改判](20260925_DESIGN_章节定位把手改判.md) §7 | 待裁定条 | **本 commit 已回改**（标"2026-10-06 裁定 32 拍板"并指向本篇） |
| [IMPL 裁定 24](../tech/impl/20260925_IMPL_裁定24定位把手改判.md) §6-1 | 待裁定项 1 | **本 commit 已标注**拍板状态与指针 |
| 内部审查「遥测链路与便利开关的三处缺陷及配套欠账」§三-1 | 留账条 | 实现落地后由实现者结清 |

### 4.4 工具描述面

`src/server.ts` 三个工具的 description 若提及 mode/响应包装字段（实现时 grep `mode` 复核），同步换名——工具描述是 Agent 唯一看得见的契约，漏了它等于契约只改了一半。

---

## 5. 验收口径（实现篇 IMPL 按此自查）

1. 全仓 `grep -rn "plain_text\|degraded_summary\|\"structured\"\|mode_reason" src README.md docs/prd AGENTS.md` → 仅历史快照（带作废指向）残留。
2. 任一业务失败响应：有 `error`、无 `error` 的成功响应恒不出现该字段；查无结构完好文档 ⇒ `structure_level: "full"`。
3. §4.2 的 6 个测试文件改断言后全绿，`npm run check` 全绿。
4. 遥测 JSONL 里失败记录的 `structure_level` 不再恒为 `none`（实况值），§三-1 结清。

---

## 6. 参数面扩展（2026-10-06 同日对齐期拍板，并入裁定 32 一起落地）

对齐契约时逐参数盘了 `smart_read_section` 的入参面，开发者追加三项决定（参数改名同属 wire 变更，趁未开源与响应包装改名一笔做掉）：

### 6.1 `line` → `section_line`

- **问题**：`line` 有两副面孔——单独给时接受节内**任意**行号定位（search 命中行直接抄来下钻走的就是这路，`sectionAtLine` 找包含行）；与 `heading` 同给时却**必须等于该节起始行**（不等即报漂移，`src/router.ts:820`）。参数描述只写了"起始行号"那一面，名字也看不出"定位用"的职责，还与 `start_from_line`（从哪行开始给内容）撞形。
- **裁定**：改名 `section_line`。描述重写为：落在目标章节里的任意行号（定位用）；与 `heading` 同给时必须是该节起始行，作核对。`smart_read_search` 描述里"命中行号抄给 line"的提法同步换名。

### 6.2 删除 `upto` 入参

- **问题**：`upto` 是纯核对参数，且**结果上无影响**——定位靠 `heading`/`section_line`，漂移检测由 `doc_version` 戳承担（戳一致 ⇒ 内容相同 ⇒ `upto` 恒等于节尾，不可能对不上；戳不符 ⇒ 按 §7 一律回业务失败）。它唯一能抓的是"调用方单独抄错了结束行"——而即便如此读出的内容也一字不差，报错纯属旁白。为低频发报器占一个入参数位、让每次照抄多抄一个数，不值。
- **裁定**：**入参删除 `upto`**。zod strict 下带 `upto` 的旧调用走 -32602（未开源，不留兼容期，与 §2.5 同口径）。
- **印刷面保留**：目录行尾注 `{起-止 …}` 与 breadcrumb 定位凭据里的起止行号**照常印**——"这节到哪行结束"是有用的导航信息；变的是它不再是入参。所有"照抄即用"的串（`sectionHint` 等 hint、breadcrumb 的用法说明）不得再含 `upto=` 参数位，定位凭据注释写明"upto 仅供参考、不是入参"，防诱导照抄（裁定 25"可直接抄回的定位参数"精神的延续：印出去的每个参数位都必须能直接调成功）。

### 6.3 `depth` 描述补全

- **问题**：zod 放到 0-6（`src/server.ts:120`），描述只写 0/1/2——给 3-6 能跑（递归展开更多层）但描述没告诉调用方。
- **裁定**：不动 schema（维持 0-6），描述补"3-6 同理继续递归展开更深子节"。

### 6.4 顺手清理（实现时带上）

- `src/router.ts:811-813` 的"heading 与 line 至少要给一个" in-band 兜底是死代码——zod refine（`src/server.ts:126-128`）已在协议层拦成 -32602，永远走不到。删除或留防御由实现者定，IMPL 记一笔即可。
> **已废止（2026-10-06 同日 §7 改判）：以下旧段仅为历史方案，不得实施。**

- **待裁定 D 已拍（2026-10-06 开发者），并入本裁定**：戳不符 + `start_from_line` ⇒ **忽略该参数、从节首直接重读**——不拒绝（省一轮往返），也绝不拿旧版本行号切新版本文件（豁免派的风险点）。处置链：标题/section_line 正常走四级匹配重新定位 → 定位成功则从节首照读（等效于没带 `start_from_line` 的调用）→ notices 声明"你带的 start_from_line 是旧版本的入场行号，已忽略，从节首照读"；定位失败走查无响应包装照旧。与既有同族口径的关系：`content_offset`/`outline_from_line` 维持"戳不符即作废拒绝"（它们是**续读断点**，丢了断点这次调用就没有意义）；`start_from_line` 是**入场点**，丢掉它还有"从节首读"这个有意义的保底，故处置不同——此句实现时回写进 PRD §4.2 版本戳闭环段。原账：内部审查「照抄即失败的hint与作废族漏项」§二，落地后结清。

> **现行唯一行为**：所有 `doc_version` 不符均在定位阶段回业务失败，走不到 `start_from_line`。见同文 §7 与 [IMPL 裁定 32](../tech/impl/20261007_IMPL_裁定32响应包装契约拆分.md)。

### 6.5 参数面影响面（并入 §4 一起过）

`src/server.ts` section schema 与描述、`src/router.ts:819-822`（坐标核对分支删 upto 支）、`src/envelope.ts` 各 hint 生成（不再印 `upto=`）、`src/types.ts:229` `SectionHandle` 注释、breadcrumb 组装处（`src/pipeline/sectionReader.ts:41-43` 注释同步）、6 个测试文件中断言 hint/定位凭据处、README 与 PRD §3.4 的入参表。

---

## 7. 版本戳不符一律报错（2026-10-06 对齐期拍板，**改判裁定 30 的第三分叉**）

### 7.1 拍板原文与改判范围

开发者原话：**"doc_version 不匹配都直接返回版本不匹配错误。"**

裁定 30 原口径是三分叉（AGENTS.md §2.4 成文）：戳一致 ⇒ 才有资格说"文件版本没变"；戳不符 + 定位 ⇒ **软照读 + 不归因 notice**；戳不符 + 续读游标 ⇒ 游标作废。**本裁定砍掉中间那支**：`smart_read_section` 的 `doc_version` 与当前版本不符时，无论带的是定位凭据还是任何游标参数，**一律回业务失败响应**——`error` 载"版本戳与当前版本不符"（不归因措辞保留：文件可能改了，也不排除戳来自别份文档），hint 给"重取目录"的可抄路径；`structure_level` 按 §3.1 填当前版本的真实档位（当前版本已解析在手）。

### 7.2 随之了结与删除的东西

- **待裁定 D 了结**（内部审查「照抄即失败的hint与作废族漏项」§二）：`start_from_line` 无需单独立族——戳不符在定位阶段就被拒，根本走不到它。比"入族"更彻底。
- **删除软照读机制**：`src/router.ts:91` 的 `STALE_STAMP_NOTICE`、`locateSection` 里的 `staleStamp` 分叉（`:800-803`）、措辞二分叉 notice（`:826-830` 中戳不符那支）整体删除。
- **保留**：戳一致时的"坐标对不上 ⇒ 照读 + notices 报新范围"（同戳 = 内容相同，只可能是调用方抄错，那不是版本问题，裁定 24 的这支不动）；outline 带 `outline_from_line` 的戳不符作废（文案统一为新口径）；search 不收 `doc_version`，无影响。

### 7.3 改判回改点（实现 commit 同步做，AGENTS §4.1-6）

| 文档 | 位置 | 回写 |
| :--- | :--- | :--- |
| `AGENTS.md` | §2 第 4 条的措辞三分叉句 | 改为两态：戳一致 ⇒ 照读；戳不符 ⇒ 一律版本不匹配失败响应。标注裁定 32 改判与日期 |
| PRD | §4.2 版本戳闭环段 | 同上口径改写 |
| [IMPL 裁定 30](../tech/impl/20261002_IMPL_裁定30CAS版本戳闭环.md) | 三分叉描述小节 | 标"2026-10-06 裁定 32 改判"+ 指针，不抹历史 |
| `tests/integration/ruling30-cas-stamp.test.ts` | 断言软照读行为的用例 | 改断失败响应（§4.2 内一并过） |

### 7.4 验收补充（并入 §5）

5. `doc_version` 不符的 section 调用（带 heading/section_line/content_offset/start_from_line 任意组合）一律回 `error` 响应包装，全仓 grep `STALE_STAMP` → 0。
