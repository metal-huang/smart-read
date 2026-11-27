# IMPL：从 wire 去掉 section_id（内部索引保留）

> 日期：2026-11-27 · 方案：[DESIGN 去掉 wire 上的 section_id](../../design/20261127_DESIGN_去掉wire上的section_id.md)（用户 2026-11-27 批准）
> 测量工作区：`<repo>`，基线 `bb49057`，改动未提交时实测。

## 一、交付范围

把 `section_id` 从 section 响应的 wire 上整体摘掉，内部索引一律不动。

| 文件 | 改动 |
| :--- | :--- |
| `src/pipeline/sectionReader.ts` | `ReadSectionPayload` 去掉 `section_id`（原为 `string \| null`）；`children` 每项去掉 `section_id`；preamble 分支的 `section_id: null` 一并删除 |
| `src/pipeline/outlineRender.ts` | `SectionChildWire` 去掉 `section_id`（这是**纯 wire 形状**，`readSection` 与 `childrenWouldTruncate` 共用）；`childrenWouldTruncate` 的试算形状同步去掉，否则试算比真实出网胖、闸值与实际行为分叉。`toEntry` 的 `section_id: node.id` **保留**——`OutlineEntry` 是内部结构（翻页、折叠判定、tags 装配），出网载体是 `outlineLine` 印的 Markdown 行，从不序列化 `section_id` |
| `src/types.ts` | `OutlineEntry` 的注释改写：它**不是** wire 形态，是内部形态；`section_id` 留作内部对账。`SectionMeta.titleOrdinal`、`SectionHandle` 注释同步注明「id 已不出网」。字段本身零改动 |
| `src/server.ts` | section 工具描述里 `section_id and section_path are null` 改为 `not a section: section_path is null` |
| `src/config.ts` | `sectionEnvelopeBytes` **2000 → 1500**（依据见 §三）；`sectionIdSlugMaxChars` 注释改写：id 不出网，但仍是 tags 键与段落菜单缓存键，18 KB 的键照样吃内存，闸值保留 |
| `src/pipeline/sectionIndexer.ts` | `slugify` 注释同步（限长理由从「响应字节」改为「内存键」） |

**内部一律未动**：`ParsedDoc.index`（section_id → 节点）、tags 键、`paragraphMapCache` 键、`SearchSectionDoc.id`、`IndexedNode.id`、`SectionHandle`（本无 id）、`sectionIdSlugMaxChars` 的取值与 `allocateId` 的「试到空位」去重规则。

**不新增替代字段**：DESIGN §二 的理由成立且已实现为「零新增」——`ReadSectionPayload` 的字段集只减不增。

## 二、字节前后对照（实测）

### 2.1 方法

一次性脚本（`tests/.tmp/`，被 gitignore，不入仓）走 InMemoryTransport 真实 server 往返：

- **语料**：245 篇 —— 本仓 `README.md` / `README.zh-CN.md` / `AGENTS.md` + `docs/` 全部 `.md`，加 `<local-corpus>` 全盘 13,136 篇里按固定步长均匀抽样 40 篇（覆盖长短）。
- **抽样**：每篇最多 12 节（均匀取首尾），共 **2,015 次 section 调用**，`depth=0`。
- **口径**：`Buffer.byteLength(JSON.stringify(...), "utf8")`。「固定开销」= 整响应字节 − `JSON.stringify(payload.content)` 字节。
- **逐字段拆解用可加和法**：扁平 JSON 对象的总字节 = 2（花括号）+ Σ(`"key":value` + 逗号位) − 2，各项严格可加，和与实测总字节逐次校验（差值 > 1B 即抛错，2,015 次全通过）。
- **before 侧**：本次未改 id 生成规则，故从内部索引取出的 id 就是当初回带的值。按 `"section_id":<id>,` 的槽位字节精确重建 before，与改动前真实跑一遍的结果对照一致（Δ < 0.2B）。

### 2.2 总账

| 指标（均值/次） | before | after | Δ |
| :--- | ---: | ---: | ---: |
| 整响应 | 2,370.7 B | 2,156.4 B | **−214.3 B（−9.0%）** |
| `payload` | 2,039.0 B | 1,824.7 B | −214.3 B（−10.5%） |
| `content`（正文，应逐字节不变） | 1,115.7 B | 1,115.7 B | 0 |
| **固定开销（整响应 − 正文）** | **1,255.0 B** | **1,040.7 B** | **−214.3 B（−17.1%）** |
| `children` 数组 | 209.3 B | 99.5 B | −109.8 B（−52.5%） |
| `section_path` | 99.0 B | 99.0 B | 0 |

**2,015 次调用的正文逐字节不变**（脚本专门断言 `contentJsonBytes` 前后相等，0 处不一致）——去字段没碰任何定位或正文路径。

去掉的 214.3B 与 id 槽位合计 214.3B（顶层 `section_id` 槽 104.5B + `children[].section_id` 槽 109.8B）逐字节对上。槽位比裸 id 字符串多出的部分就是键名 `"section_id":` 与逗号。

### 2.3 按节的规模看降幅

| 切法 | n | 固定开销 before | after | 降幅 |
| :--- | ---: | ---: | ---: | ---: |
| 全部节 | 2,015 | 1,255 B | 1,041 B | −17.1% |
| 无子节的节 | 1,641 | 1,046 B | 936 B | −10.5% |
| 有子节的节 | 374 | 2,172 B | 1,500 B | −31.0% |
| 3–6 个子节 | 221 | 1,940 B | 1,382 B | −28.7% |
| 7+ 个子节 | 107 | 2,954 B | 1,865 B | −36.9% |

子节越多省得越多——这正是 `children[].section_id` 逐条回带的性质。单条最长 id 见 87 字符（`s-` + 标题路径），即单条槽位可到 100B 上下。

### 2.4 单文档对照（同文档多节均值）

| 文档 | 节数 | before | after | 降幅 |
| :--- | ---: | ---: | ---: | ---: |
| `README.md` | 12 | 3,225 B | 3,061 B | −5.1% |
| `README.zh-CN.md` | 12 | 3,278 B | 3,129 B | −4.5% |
| `AGENTS.md` | 6 | 5,021 B | 4,867 B | −3.1% |
| 一份 12 节的 docs 长文 | 12 | 3,172 B | 2,810 B | −11.4% |
| 一份 12 节的 docs 长文 | 12 | 2,940 B | 2,679 B | −8.9% |

降幅与「该文档的节有多深、子节有多少」强相关：短标题 + 无子节的文档降 3–5%，长标题路径 + 多子节的文档降 10% 以上。

## 三、`sectionEnvelopeBytes` 重标：2000 → 1500

### 3.1 旧值的构成与本次被改写的那两行

旧值 1,988 来自 174 次 section 响应的逐字段拆解（2026-10-15，见 [IMPL 裁定 34](20261015_IMPL_裁定34阅读成本判据.md)）：

| 字段 | 旧值 | 本次 |
| :--- | ---: | :--- |
| `children` | 755 | **被改写** |
| `next_actions_hint` | 491 | 未动 |
| 顶层字段与 JSON 结构 | 340 | 未动 |
| `breadcrumb` | 242 | 未动 |
| `section_path` + `section_id` | 160 | **被改写** |

### 3.2 重算

只重算被改写的两行，其余沿用旧值——同一方法（逐字段拆解求和），不换口径。

- **`children`**：本轮实测 id 槽占 `children` 总额 **52.9%**（有子节样本，n=374；全样本 52.5%）。旧值 755 × (1 − 0.529) = **356**。
- **`section_path` + `section_id`**：`section_id` 槽占该行 **47.6%**（`section_path` 槽 115.0B / `section_id` 槽 104.5B，本轮实测）。旧值 160 × (1 − 0.476) = **84**。

| 字段 | 旧 | 新 |
| :--- | ---: | ---: |
| `children` | 755 | 356 |
| `next_actions_hint` | 491 | 491 |
| 顶层字段与 JSON 结构 | 340 | 340 |
| `breadcrumb` | 242 | 242 |
| `section_path`（+ 已移除的 `section_id`） | 160 | 84 |
| **合计** | **1,988** | **1,513** |

**取整 1,500**（误差 −0.9%）。取整而非取 1,513：与旧值同一惯例（旧值 1,988 → 2,000，误差 +0.6%），整数便于测试断言与文案阅读。

### 3.3 为什么不直接按比例缩放

按比例缩放（1,988 × 本轮实测 0.829 = 1,648）会**高估**，因为它把本轮语料的 id 占比套到旧语料上，而旧语料的 `children` 规模大得多（755B vs 本轮 209B）。子节越多 id 占比越高（见 §2.3 的 52.9% vs 全样本 52.5%），比例缩放会吃掉这个非线性。逐字段重算把两行的规模各自留在旧语料的量级上，是旧方法的直接延续。

**如实声明**：本轮无法重跑旧语料的 174 次测量（那批文档是当时临时的，未入仓），故旧的四行只能沿用旧值。这是本重标唯一的近似来源。三档数字并存供后续核对：

| 口径 | 值 |
| :--- | ---: |
| 逐字段重算（采用） | 1,513 → **1,500** |
| 本轮语料按比例缩放 | 1,649 |
| 本轮语料实测固定开销（直接量） | 1,041 |

第三个数比前两个都低，因为本轮语料平均每节只有 1.0 个子节，而旧语料是 174 次真实语义文档轮（多为有子节的容器节）。取 1,500 落在中间偏保守：宁可略微高估单次开销，也不会让 `k*` 虚高（`k*` 偏高会把 Agent 推去整读，方向更安全）。

### 3.4 `k*` 的影响

`k* = floor(N×D / (D + N×E))`，`E` 从 2000 降到 1500 ⇒ `k*` 变大（更多节才越过盈亏线）：

| 文档 | N | D | k*(E=2000) | k*(E=1500) |
| :--- | ---: | ---: | ---: | ---: |
| 100 节 / 195 KB | 100 | 200,000 | 50 | 57 |
| [IMPL 裁定 34](20261015_IMPL_裁定34阅读成本判据.md) §四 样例 | 98 | 195,785 | 48 | 55 |
| 无标题大文档 | 30 | 48,000 | 13 | 15 |
| 无标题小散文 | 4 | 9,700 | 2 | 2 |
| [DESIGN 裁定 34](../../design/20261015_DESIGN_阅读成本判据.md) 边界样例 | 9 | 143,163 | 7 | 8 |

**影响的文案**：成本句 `about 2 KB` → `about 1.5 KB`（`router.ts` 的 `costSentence` 按 `CONFIG.sectionEnvelopeBytes / 1024` 现算，改常量即自动跟上）。DESIGN 裁定 34 里「取整会在阈值边界上翻转档位」那条注记的前提（`N=9、D=143,163` 时 7 变 8）在新值下同样成立——该样例的 `k*` 恰好从 7 抬到 8，跨过 `outlineSmallDocThreshold=8`，两档建议方向相同（都是「别整读」），结论不变。

**自洽核对**：`tests/integration/reading-guide-cost.test.ts` 全部 13 条通过。该文件的期望值由测试内独立重写的公式现算、只引用 `CONFIG.sectionEnvelopeBytes`，不硬编码任何节数或 KB 数——常量一改，断言自动跟上，这本身就是「重标后数字自洽」的机器守卫。

## 四、测试改动清单

15 个文件提到 `section_id`。逐条判定「内部 id 断言」还是「wire 断言」：

| 文件 | 判定 | 处理 |
| :--- | :--- | :--- |
| `tests/unit/outlineRender.test.ts` | **内部**（`rendered.entries[].section_id`，`OutlineEntry` 是内部结构） | **不动**（8 处全保留） |
| `tests/unit/sectionIndexer.test.ts` | **内部**（id 生成规则、去重后缀） | **不动** |
| `tests/integration/duplicate-heading-ordinals.test.ts` | **内部**（显示序号不改 id / title） | **不动**（本 commit 未触碰该文件；其测试名措辞调整发生在前一 commit `934c689`） |
| `tests/integration/answer-eval.test.ts` | **内部**（`OutlineEntry` 夹具） | **不动** |
| `tests/fixtures/small-50-lines.md`、`no-heading-prose.md` | 语料正文里出现该词 | **不动**（fixture 哈希钉死） |
| `tests/integration/m2-actions.test.ts` | 混合 | ①`children` 类型去掉 `section_id`；②「回带的 section_id 由内容决定」改为断言字段不存在 + 用 `line_range`/`section_path` 对账确定性；③降级 chunk 的 `chunk-1` 断言改为断言字段不存在 + `section_path` 为 `(Paragraph group 1)`；④跨文档 id 相等改为 `section_path` 相等 + 两处断言字段不存在 |
| `tests/integration/section-meta-budget.test.ts` | wire | ①`children[].section_id` 长度上限断言改为断言字段不存在；②`payload.section_id === target.section_id` 改为断言字段不存在（交叉核对改由 `line_range` 承担）；③文件头注释同步 |
| `tests/integration/section-children-window.test.ts` | wire | ①`SectionPayload.children` 类型去字段；②「1000 子节的 id 序列」改为断言 `line` 序列（3, 7, 11, …）+ 断言每项无该字段；③逐跳稳定性对账从 id 换成 `line` |
| `tests/integration/ruling24-locator.test.ts` | wire | 文头零散行：断言字段不存在 + 保留 `section_path` 为 null 的真语义断言 |
| `tests/integration/search-actions.test.ts` | wire | 同上（preamble 下钻） |
| `tests/integration/search-region-label.test.ts` | wire | 同上 |
| `tests/smoke/handshake.test.ts` | wire | ①`section_id === "s-架构总览"` 改为断言字段不存在 + `section_path === "架构总览"`；②第 518 行「section 收到 `section_id` 参数 → -32602」**不动**（那是入参侧 strict 校验，与响应字段无关） |

**保留的真语义断言**：「preamble 时 `section_path` 为 null」全部保留，它们现在独自承担「这不是章节」的表达。

## 五、验收对照

| DESIGN 验收条 | 结果 |
| :--- | :--- |
| 1. outline/section 响应无 `section_id`（顶层与 children 均无），其它字段照旧 | 通过。新增断言覆盖顶层与 children 两处；`section_path`/`breadcrumb`/`line_range`/`children` 其余字段的既有断言全绿 |
| 2. preamble 响应无 `section_id`，`section_path` 仍为 null | 通过（3 个测试文件覆盖） |
| 3. 定位零退化 | 通过。`heading`/`section_line` 定位、同名节序号、第四级剥尾注、search 命中下钻的既有测试全绿；2,015 次实测正文逐字节不变 |
| 4. 同文档 section 响应字节实测下降 | 通过。§2.4 给出逐文档数字，全体 −17.1% 固定开销 |
| 5. `sectionEnvelopeBytes` 重标后盈亏数字自洽 | 通过。§3.4，`reading-guide-cost.test.ts` 13/13 |
| 6. check / check:perf / check:full 全绿 | 见 §六 |

## 六、门禁

2026-11-27，本工作区，改动未提交时实测：

| 命令 | 结果 |
| :--- | :--- |
| 定向测试（m2-actions、ruling24-locator、section-children-window、section-meta-budget、handshake、duplicate-heading-ordinals、reading-guide-cost、search-actions、search-region-label、heading-limit、outlineRender、sectionIndexer） | **12 文件 / 247 条全绿** |
| `npm run check` | **11/11 通过** |
| `npm run check:perf` | **通过**（22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽） |
| `npm run check:full` | **13/13 通过** |

lint 棘轮：改动前 HEAD 为 124 warn / 0 error，改动后同为 124 / 0。中途曾因把断言写长使 `search-actions.test.ts` 的一个测试函数越过 `max-lines-per-function` 而变 125，缩短后回到 124——基线未放松。

## 七、未验项与如实声明

1. **旧语料无法重跑**：1,988 的原始 174 次测量所用文档是当时临时的、未入仓，故 §3.2 里未改写的四行只能沿用旧值。重算出的 1,513 有这一层近似。
2. **<local-corpus> 抽样非随机**：按固定步长均匀抽取 40/13,136 篇，覆盖长短但没有做分层随机。数字是本语料下的事实陈述，不外推为全站统计结论。
3. **`depth>0` 未单独测**：全部实测走 `depth=0`（盈亏判据与绝大多数调用都在这一档）。`depth>0` 时 `children` 更大、id 占比更高，降幅只会更大，不影响常量取值的保守性。
4. **跨模型独立审查**：已完成（GLM），结论见 §八。本节 1–3 条是**实现会话自己**的实测口径，与 §八 审查侧的独立复测不是同一次测量，语料与样本量都不同，故数字不重合，属正常。

## 八、审查收口（2026-11-27/28）

### 8.1 结论

**GLM 跨模型独立审查放行，无 P0/P1。** 审查由实现者之外的独立会话执行（DESIGN §八 第 4 步、验收第 6 条），审查方不采信本 IMPL 的自测数字，全部重跑。

### 8.2 两条 P2 与处置

| # | P2 | 处置 |
| :--- | :--- | :--- |
| 1 | 本 IMPL §四 表格把 `tests/integration/duplicate-heading-ordinals.test.ts` 标为「只改测试名措辞」，字面读起来像本次实现改的，实为该文件措辞调整发生在**前一个 commit** `934c689` | 已改：明确写「本 commit 未触碰该文件；其测试名措辞调整发生在前一 commit `934c689`」 |
| 2 | `tests/integration/m2-actions.test.ts` 的 fixture 注释字面像 wire 承诺（「两份文档含完全相同的标题路径 → section_id 字面量相同」），而该 id 已不出网，后来读者会误以为响应里还有它 | 已改：补「内部」限定，并加一行注明「该 id 自 2026-11-27 起不再出现在 response body 里，此处只讲内部索引口径」 |

两条均在 `61d60f5` 内一并处置（文档订正 + 测试注释，无行为改动）。

### 8.3 审查独立核验

审查侧自建探针与度量，不复用本 IMPL 脚本：

| 核验项 | 结果 |
| :--- | :--- |
| 真实 MCP 探针（InMemoryTransport 走真实 server） | **28/28 通过**：outline、section `depth=0`、`depth=2`、preamble、search 命中、查无、戳不符七个面，`section_id` 全部 **0 命中** |
| 内部索引未误删 | 通过：`ParsedDoc.index`、tags 键、`paragraphMapCache` 键、`SearchSectionDoc.id`、`IndexedNode.id` 均在，id 生成与去重规则未变 |
| 定位零退化 | 通过：同名节序号、第四级剥尾注、search 命中下钻、preamble（`section_path` 仍为 null）、`unverified` 哨兵五条链路逐条回归 |
| 字节对照（独立重建 before 树） | **1,191 次调用**：固定开销 **1,233.7 B → 1,026.4 B（−207.3 B）**，与 id 槽位合计 **207.1 B** 逐字节对上（余 0.2 B 为均值的浮点尾数）；**正文逐字节一致** |
| `sectionEnvelopeBytes = 1500` 取值 | **站得住**：审查侧独立量到真值 1,026–1,041 B/次，1,500 对真值偏高 ⇒ `k*` 偏小 ⇒ 把 Agent 略多推向整读，方向保守安全 |
| `reading-guide-cost.test.ts` | **13/13** 通过（期望值由测试内独立重写的公式现算，只引用常量） |

**与 §二 数字的差异声明**：§二 是 2,015 次调用、−214.3 B；§八 是 1,191 次调用、−207.3 B。两次语料抽样不同（§二 含 `<local-corpus>` 抽样 40 篇，审查侧样本另取），单次均值本就随「有子节比例」漂移，故两个数不必相等；两者指向同一结论：**省下的量恰好等于 id 槽位本身**，正文零变化。文档里引用时按「哪一次测量」标明出处，不混用。

### 8.4 配套文档修正

本轮另有两笔配套文档修正，与本实现同批：

| commit | 内容 |
| :--- | :--- |
| `2f70049` | README 双档 preamble 段残留的 `section_id` 口径修正（原文仍写「preamble 时 `section_id` 为 null」，与移除后的实际不符） |
| `977d8e2` | [DESIGN 阅读成本判据](../../design/20261015_DESIGN_阅读成本判据.md) 补交付状态行（`sectionEnvelopeBytes` 是那份设计的判据常量，本次重标后其方案状态需要一眼判据） |
