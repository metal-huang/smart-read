# IMPL：search 增加 case_sensitive 可选开关

> 日期：2026-11-16 · 对应 DESIGN：[20261115_DESIGN_search大小写敏感开关](../../design/20261115_DESIGN_search大小写敏感开关.md)（主仓 `81c2d3a`，用户 2026-11-16 批准实现）
> 范围：`smart_read_search` 新增一个可选布尔参数 `case_sensitive`。缺省或 `false` 时行为与今天逐字节一致。MCP 工具集、索引结构、内存占用、`context`/`limit`/聚焦/40 KB 预算/`total_hits`/`shown_hits` 口径一字未改。

## 一、落地清单

| 文件 | 改动 |
| :--- | :--- |
| `src/search/tokenizer.ts` | `TOKEN_RE` 字符类补 `A-Z`；新增 `tokenizePreservingCase(text, withUnigrams=false)`（复用同一 `TOKEN_RE`，不做 `toLowerCase`） |
| `src/search/searchIndex.ts` | `runSearch` 增加可选 `caseSensitive`；`collectHits` 打分恒定用小写 tf、行级判定按原样大小写切词比对；`caseSensitive=true` 时关闭 fuzzy 兜底层 |
| `src/types.ts` | `SearchArgs` 增加 `case_sensitive?: boolean` |
| `src/server.ts` | search 增加 `case_sensitive` 属性（`type: boolean, default: false`）与中文口径的英文描述；`argsSchema` 增加严格布尔 `z.boolean().optional()`；`query` 描述由「Matching is case-insensitive.」改为「case-insensitive by default; set case_sensitive true to require exact case」 |
| `src/router.ts` | `handleSearch` 把 `args.case_sensitive` 传给 `runSearch`；空命中 notice 在 case_sensitive 模式改说「case-sensitive + fuzzy 已关闭」，不谎称「拼写变体已试过」 |
| `src/cli/args.ts` | 新增布尔开关 `--case-sensitive`（出现即 true，支持 `=true/false`），映射 MCP 的 `case_sensitive`；`USAGE`、旗标白名单、动作归属同步 |
| `src/cli/main.ts` | `runSearch` 把 `caseSensitive` 映射成 `case_sensitive` 传给 `handleSearch` |
| `tests/unit/tokenizer.test.ts` | 新增保留大小写切词单测（大写首字母不被吞、CJK 与 `tokenize`/`tokenizeForIndex` 逐字一致） |
| `tests/unit/searchIndex.test.ts` | 新增 `runSearch(caseSensitive)` 单测（默认逐字节不变、大小写不一致不命中、多词 exact/partial、fuzzy 关闭、CJK 两模式一致） |
| `tests/integration/search-case-sensitive.test.ts` | 新增 MCP 端到端验收（上述行为 + 严格布尔 + search 仍不收 `doc_version`） |
| `tests/unit/cliArgs.test.ts`、`tests/integration/cli-actions.test.ts` | CLI `--case-sensitive` 解析与「CLI 与 MCP 对照逐字节一致」断言 |
| `tests/smoke/handshake.test.ts` | 参数计数 14→15；`propsOf` search 加 `case_sensitive`；参数契约表补 `case_sensitive`；「14 处」改「15 处」 |

`AGENTS.md` 未提及参数数量，按 DESIGN §四「AGENTS 若提及参数数则同步」无需改动。

## 二、关键实现裁定

### 2.1 为什么 `TOKEN_RE` 要补 `A-Z`

现有 `TOKEN_RE` 的拉丁分支是 `[a-z0-9_]+`。它成立的前提是**所有调用方先 `toLowerCase()`**（`tokenize`、`tokenizeForIndex`、`wordTokenizer.makeWords`、`wordStarts`）。保留大小写的切词若直接复用 `[a-z0-9_]`，`Install` 只会切出 `nstall`（大写 `I` 不被识别）。故把字符类扩到 `[a-zA-Z0-9_]`。既有调用方折叠后不再有大写字母，加入 `A-Z` 对它们逐字节无影响（有单测与既有全部 search 测试兜底）。

### 2.2 打分用小写 tf，判定用原样大小写

索引里的 `tf` 恒为小写（`buildSearchIndex` 走 `tokenizeForIndex`）。DESIGN §二明确：候选筛选仍走小写索引（小写是大写的超集，不会漏候选），只在行级判定时按原样比一遍。落地即：

- `collectHits` 的 `bm25Score` 用 `scoreTerms = caseSensitive ? terms.map(toLowerCase) : terms`——保证 case_sensitive 的原样词（如 `Install`）也能在 `tf`（`install`）上拿到正分，doc 不被误跳过。
- 行级 `lineTokens` 在 case_sensitive 时用 `tokenizePreservingCase(text, true)`（`withUnigrams=true` 对齐 `tokenizeForIndex`，使 CJK 单字查询的命中行与默认模式一致），否则用原 `indexTokens`。
- `termSet` 用原样 `terms`，`matched === termSet.size` 判 exact/partial，大小写完全一致才算含该词。

排序仍用同一 `bm25` 分，未改。

### 2.3 关闭 fuzzy 兜底层

`runSearch` 在 case_sensitive 且 BM25 层零命中时直接返回空，不进 `fuzzyExpand`。理由见 DESIGN §三-2：fuzzy 候选来自大小写折叠词表，与「必须一样的大小写」自相矛盾。空命中建议由 `router.handleSearch` 产出；该分支在 case_sensitive 下改用专门措辞（明说 fuzzy 已关闭），不再断言「拼写变体已试过」——与 2026-09-27 裁定②「措辞不许说谎」同款。

### 2.4 `terms` 回带折叠成小写，仅为聚焦

`runSearch` 回带的 `terms` 只服务命中行长行聚焦取窗，而 `hitFormat` 在行的小写形上定位词出现位置。case_sensitive 命中已保证精确大小写存在，折叠只改字符不改下标，故 `terms` 在 case_sensitive 时折叠成小写返回，聚焦结果与默认模式同口径，`hitFormat` 代码一字未动。

### 2.5 CLI 布尔开关

`--case-sensitive` 是**值-less 开关**：出现即 true，不消费下一个 token（避免把后续旗标当值）。另支持 `--case-sensitive=true/false` 逃生写法；取值非 `true/false` 按用法错误拒（退出码 2）。它只属于 search 动作，其它动作出现按「does not apply」拒——与既有旗标白名单同口径。

## 三、参数与工具描述长度（实测）

测量时间 2026-11-16，工作区 HEAD `81c2d3a` + 本 IMPL 改动未提交状态；用真实 `tools/list`（`InMemoryTransport` + `createSmartReadServer`）逐条量 `description.length`（UTF-16 码元）与 `Buffer.byteLength(..., "utf8")`。

工具级（双闸：1500 码元 / 1900 字节）：

| 工具 | 码元 | 字节 | 判定 |
| :--- | ---: | ---: | :--- |
| smart_read_outline | 1221 | 1230 | 通过 |
| smart_read_section | 1287 | 1296 | 通过 |
| smart_read_search | 1368 | 1376 | 通过（本轮未改工具级描述） |

参数级（闸：1900 字节，共 15 个）：

| 参数 | 字节 |
| :--- | ---: |
| smart_read_outline.path | 373 |
| smart_read_outline.outline_from_line | 163 |
| smart_read_outline.doc_version | 197 |
| smart_read_section.heading | 646 |
| smart_read_section.section_line | 331 |
| smart_read_section.doc_version | 296 |
| smart_read_section.depth | 640 |
| smart_read_section.content_offset | 191 |
| smart_read_section.start_from_line | 329 |
| smart_read_section.path | 446 |
| smart_read_search.query | 190 |
| smart_read_search.path | 367 |
| smart_read_search.limit | 249 |
| smart_read_search.context | 184 |
| smart_read_search.case_sensitive | 596 |

最大参数 `smart_read_section.heading` 646 字节，新参数 `case_sensitive` 596 字节，均远低于 1900。这些数字只作本次快照；守卫不断言具体数值，以 `tests/smoke/handshake.test.ts` 的 `expectDescriptionBudgets` 为准。

## 四、测试与验证

- 默认模式逐字节不变：既有 search 集成测试（`search-actions`、`search-byte-gate`）全绿；新增用例显式断言「不传」与「`case_sensitive: false`」的 `results` 逐字节相同。
- case_sensitive 行为：`tests/unit/searchIndex.test.ts`、`tests/integration/search-case-sensitive.test.ts` 覆盖大小写不一致不命中、一致命中、多词 exact/partial、fuzzy 关闭（构造只会被 fuzzy 命中的查询证明返回空）、CJK 两模式一致。
- CLI 对照：`tests/integration/cli-actions.test.ts` 断言 `--case-sensitive` 的 stdout 与 MCP `handleSearch(case_sensitive=true)` 的 `payload.results` 全等，且不同于不区分大小写结果。
- 参数计数与描述闸：`tests/smoke/handshake.test.ts` 参数计数 15、15 处非空/无 CJK/契约、双闸全绿。
- 门禁：`npm run check`、`npm run check:perf`、`npm run check:full`（结果见交付报告）。

验证入口：`npm test -- search`、`npm test -- handshake`、`npm run check`、`npm run check:perf`、`npm run check:full`。

## 五、未验 / 边界

- 未做浏览器/真实 Agent 端到端盲测（本仓无该执行面）；行为由单测与集成测试覆盖。
- case_sensitive 下的长行多片段聚焦：`terms` 折叠成小写后定位，若某行同时含 `Install` 与 `install` 两种写法，聚焦片段会把两处都当作出现点——这是「行的小写形定位」既有近似的延续，不影响命中判定与原文呈现，未另设分支。
- 大小写变换改变码元长度的奇异字符（如土耳其 `İ`）下，折叠定位可能偏移——与 `tokenizer`/`hitFormat` 既有近似同口径，非本轮引入。

## 六、独立审查收口（2026-11-16）

独立对抗审查**放行，无 P0/P1/P2** 问题。

审查实跑（2026-11-16，审查在 HEAD `1645ce4` 上执行）：6 文件定向测试全绿、`check:fast` 8/8、typecheck 通过。复核项逐条通过：默认模式与改动前逐字节一致（7 条查询全等）；`case_sensitive` 只命中大小写一致行；fuzzy 关闭且空命中 notice 不谎称「拼写变体已试过」；CJK 两模式一致；CLI 与 MCP 输出逐字节一致；索引无新增字段；参数 15 且新参数 `case_sensitive` 596 字节 < 1900。以上数量为本次审查快照，具体以现场 `npm test` / `npm run check:fast` 为准。

非阻断观察 2 条，**记档不改**：

1. `case_sensitive` 空命中 notice 对纯 CJK 查询也提 "English spelling-variant fallback"，措辞冗余但不说谎、不影响判定。
2. DESIGN 头部原写「设计待用户确认」属状态自述，按本仓 `AGENTS.md` §3 不追改；本次已在 DESIGN 头部加交付状态行一并理顺为「已实现并审查收口」，不留互相矛盾的现行状态。
