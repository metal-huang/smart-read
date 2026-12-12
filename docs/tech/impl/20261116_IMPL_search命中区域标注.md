# IMPL：search 命中行区域归属标注

> 日期：2026-11-16 · 对应方案：[DESIGN search 命中区域标注](../../design/20261116_DESIGN_search命中区域标注.md)
> 范围：`smart_read_search` 的命中呈现，只加区域标签行，不改召回、排序、命中行格式、取窗、预算与计数口径。

## 一、背景与目标

`smart_read_search` 的命中行是 `行号 方式: 原文`。章节内命中前面会印锚点行（`## 标题 {起-止}`），但
frontmatter 块内与首标题前散行里的命中没有任何归属说明，做「来源核对」时只能靠行号大小与内容猜。

本实现只做一件事：给**无章节归属**的命中补一行区域标签——命中行落在 frontmatter 块内印 `[frontmatter]`，
落在首个标题之前、frontmatter 之外印 `[preamble]`。章节内命中沿用现有锚点，不印 `[section]`。

## 二、落点与实现要点

1. **解析产物补记 frontmatter 行区间**（`src/pipeline/structureParser.ts`）：
   - `ParseResult` 新增 `frontmatterRange?: Span`；处理 `yaml` 节点时取 `node.position` 的起止行
     （实测 remark-frontmatter 的 yaml 节点 position **含两侧 `---` 围栏**：opening=1、closing=闭合行），
     即 `{startLine: pos.start.line, endLine: pos.end.line}`。
   - 空块（`---\n---`，原文 trim 为空）不记录区间，避免误报 `[frontmatter]`。
2. **存进 `ParsedDoc` 内部字段**（`src/types.ts`）：`frontmatterRange?: { startLine; endLine }`。
   这是内部字段，**不进 payload**——payload 由 router 显式挑字段组装，从不整体序列化 `ParsedDoc`。
3. **命中渲染**（`src/search/hitFormat.ts`）：
   - `HitFormatOptions` 新增 `frontmatterRange?`，由 router 从 `ParsedDoc` 透传。
   - 新增 `Region = "frontmatter" | "preamble" | null` 与 `regionOf()`。判据（DESIGN §五）：
     `lineOwner` 无该行 ⇒ 无章节归属。PREAMBLE 桶（id = 空串 `PREAMBLE_DOC_ID`）就是「无章节归属」的桶
     （frontmatter 与首标题前散行都在其中）；降级 chunk 桶另有 id，故 chunk 命中恒为 `null`（本轮不做代码块/降级区域标签）。
     命中行号落在 frontmatter 区间内 ⇒ `frontmatter`，否则 ⇒ `preamble`。
   - run-length：`FormatState` 之外的渲染循环维护 `lastRegion`——只有区域切换才印标签；章节命中把
     `lastRegion` 重置为 `null`，使「frontmatter→preamble→章节锚点→再回散行」的往返也能正确重印。
   - 标签行与锚点行一样计入该命中单元的**必保字节**（`mandatory`），照常走条数/字节双闸与「首单元防死锁」；
     标签不参与打分、不是定位凭据。
   - **退化档约束（有意取舍，非缺陷）**：只有 frontmatter、无正文的文档被 `indexAsChunks` 用 `{1, lineCount}`
     单个 chunk 覆盖全文，frontmatter 行归该 chunk（`structure_level=paragraphs`）而非 PREAMBLE 桶，故**不印
     `[frontmatter]`**（整份文件就是一个块，没有「章节内外」可分）；命中行仍属该 chunk、照抄 `section_line` 可读回。
     与 DESIGN §三.1/§五「`lineOwner` 无该行才算无章节归属」的判据一致。
4. **router 透传**（`src/router.ts`）：`buildParsedDoc` 写入 `frontmatterRange`；`handleSearch` 的 `formatHits`
   选项带上它。召回、排序、聚焦取窗、`context`/`limit`、40 KB 预算、`total_hits`/`shown_hits`/`truncated` 全不变。

## 三、真实 MCP 三工具 results 文本

测试文档（`tests/integration/search-region-label.test.ts` 的 `REGION_MD`，行号见注释）：

```text
1 ---
2 title: 样例
3 zqxy: 目标词在frontmatter里
4 ---
5 intro 目标词 在正文前散行。
6
7 # 第一节
8 正文里也有目标词。
```

`smart_read_search(path, query="目标词")` 的 `payload.results`（本机 2026-11-16 实跑，逐字节）：

```text
[frontmatter]
3 exact: zqxy: 目标词在frontmatter里
[preamble]
5 exact: intro 目标词 在正文前散行。
# 第一节 {7-8}
8 exact: 正文里也有目标词。
```

- 命中行 `行号 方式: 原文` 一字未改，仍可照抄 `section_line` 下钻。
- 抄 `section_line=3` 与 `section_line=5` 调 `smart_read_section` 均成功读回文头前置区整段原文
  （`section_id` 为 null，证明它不是章节），回归了「命中行号是有效定位凭据」。

## 四、旧红 / 新绿证据

- 先写 `tests/unit/hitFormatRegion.test.ts`（含解析区间断言、三区标签、run-length、无 frontmatter 文档）。
  实现前跑：`Tests 8 failed | 1 passed` —— 8 条标签/区间断言因「当前无标签」而红。
- 实现后同一文件 `Tests 9 passed`；`hitFormat.test.ts`（63）、`searchIndex.test.ts`（28）、
  `search-actions.test.ts`（25）、`search-region-label.test.ts`（3）等全绿。
- 存量断言随新行为更新两处（老测试原本断言「无标签」）：
  `tests/unit/hitFormat.test.ts` 的 PREAMBLE 用例补 `[preamble]`；
  `tests/integration/search-actions.test.ts` 的 frontmatter 命中断言改为先出现 `[frontmatter]`。

## 五、测试覆盖

- frontmatter 命中带 `[frontmatter]`（单测 + 真实 MCP 集成）。
- 正文前散行命中带 `[preamble]`（单测 + 真实 MCP 集成）。
- 章节内命中维持锚点、无 `[section]`（单测 + 真实 MCP 集成）。
- 同一区域连续命中只印一次标签（单测）。
- frontmatter→preamble→章节锚点的切换正确（单测 + 真实 MCP 集成）。
- 章节命中后回前置散行，标签重印（单测）。
- 无 frontmatter 文档：不出现 `[frontmatter]`，前置散行出现 `[preamble]`（单测）。
- 抄命中行 `section_line` 能读回该区域（真实 MCP 回归）。
- CLI 与 MCP `payload.results` 逐字节一致（`tests/integration/search-region-label.test.ts` 对照断言）。

## 六、文件清单

- `src/pipeline/structureParser.ts`：`ParseResult.frontmatterRange`，yaml 节点 position 取区间。
- `src/types.ts`：`ParsedDoc.frontmatterRange`（内部字段，不进 payload）。
- `src/search/hitFormat.ts`：`Region`/`regionOf`、`frontmatterRange` 选项、run-length 与必保字节。
- `src/router.ts`：`buildParsedDoc` 写入、`handleSearch` 透传。
- `tests/unit/hitFormatRegion.test.ts`（新）、`tests/integration/search-region-label.test.ts`（新）、
  `tests/unit/hitFormat.test.ts` 与 `tests/integration/search-actions.test.ts`（存量断言更新）。
- `README.md` / `README.zh-CN.md`：search results 形态说明补标签。
- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md`（§3.1.3、AC-4、版本号）与 `docs/prd/20260914_PRD_修订历史.md`（v1.55）。
- `docs/design/20261116_DESIGN_search命中区域标注.md`：补实现记录指针（当时头部不标完结；收口见 §九）。

## 七、检查结果（本机 2026-11-16，工作区改动未提交态）

- `npm test --` 相关 search 单测/集成与 handshake：全绿（见上）。
- `npm run check`：11 项全通过。
- `npm run check:perf`：通过（22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽）。
- `npm run check:full`：13 项全通过（含构建、knip、完整性能守卫）。

## 八、未验项 / 后续

- 独立对抗审查（跨模型，另一会话执行）尚未进行——按 DESIGN §六-8 收口前需要。
- 代码块区域（第四态）本轮不做，已登记为后续。
- `src/server.ts` 的工具 description 未追加区域标签字样：它只描述「命中行 + 章节锚点」的触发面与最小下钻凭据，
  新增的标签是 `payload.results` 内部文本形态，完整契约由 README §3.4 承接；不改可避免触碰 description 双字节闸。

## 九、审查收口（2026-11-16）

独立对抗审查（跨模型，GLM）**放行，无 P0/P1**。1 条 P2，处置为「已修，退化档口径对齐 `1fd0608`」。

- **P2-1（已修，返修 `1fd0608`）：退化档契约口径未对齐。** 审查指出退化档（只有 frontmatter、无正文）的行为在契约层没写明，实现与测试也缺对应断言。修法：在 DESIGN §三.1/§五 与 IMPL §二.3 补「退化档例外」口径——该文档被 `indexAsChunks` 用 `{1, lineCount}` 单个 chunk 覆盖全文，frontmatter 行有 chunk 属主（`structure_level=paragraphs`），整份文件即一个块、无「章节内外」可分，故**不印 `[frontmatter]`**，命中行仍照抄 `section_line` 可读回；同批在 `tests/unit/hitFormatRegion.test.ts` 新增退化档单测，钉死「不印 `[frontmatter]`、命中行仍是有效定位凭据」。属契约对齐，非产品行为变更——实现本就按 `lineOwner` 判据走、退化档本就不印标签，`1fd0608` 未改产品代码（仅文档与测试）。

审查独立复跑（2026-11-16，主仓 HEAD `1fd0608`，干净工作区）：

- 定向测试：38 通过（`tests/unit/hitFormatRegion.test.ts` + `tests/unit/searchIndex.test.ts`）。
- `npm run check`：11/11 全绿。
- `npm run check:full`：13/13 全绿。

以上测试数为本次审查快照（带日期与 HEAD）；易腐，后续以现场 `npm test` / `npm run check` 为准。

（§八 末条「独立对抗审查（跨模型，另一会话执行）尚未进行」本节点结，现行状态以本节为准。）
