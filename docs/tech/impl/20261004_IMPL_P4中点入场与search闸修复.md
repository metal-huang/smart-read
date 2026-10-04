# IMPL：P4 三件——start_from_line 巨节中点入场 + search 40 KB 闸修复 + context 引导

> 日期：2026-10-04 ｜ 类型：IMPL（实现落地记录）
> 来源：[BACKLOG 巨节中点入场（已归档）](../../backlog/20260927_BACKLOG_巨节中点入场start_from_line_归档20261004.md)；契约同步：PRD v1.34（§3.1.2/§3.1.3）、README §三速查表、AGENTS.md §2 第 4 条。

## 1. 三件与落点

| 件 | 内容 | 主落点 |
| :-- | :-- | :-- |
| ① | `smart_read_section` 新增可选入参 `start_from_line`：超长节中途入场 | `src/router.ts`（handleSection 主路径 + 散行区路径）、`src/server.ts`（schema/zod）、`src/types.ts` |
| ② | 修 search 40 KB 主闸被顶穿：`context` + 宽行时首命中单元整体豁免字节闸 | `src/search/hitFormat.ts`（formatHits 重写） |
| ③ | search 工具描述补 context 引导（粗看语境用 context=N，不够看转 section 精读） | `src/server.ts` search description |

## 2. ① 的实现裁定（backlog 六条落地前提逐条对账）

行 → 偏移的换算纯 router 侧完成：`paragraphStartOffset(source, lineStarts, spanStart, spanEnd, target)` 在节首起拼的片段文本里 `lastIndexOf("\n\n", rel-1)` 回退段首，算出的偏移当 `contentOffset` 传入 `readSection`——`assemblePieces` 的首段也从 `node.lineRange[0]` 起拼，两个坐标系天然同原点，不需要换算。段首回退保证切点仍是段落边界，不碰反模式 4。

1. **截头 notices**：偏移 > 0 时 notice「落在第 N 行起的一段：从该段起点给，节首至第 N-1 行未交付（截的是头侧）」；落点就在节首段（偏移算得 0）则静默等同不带参。**注意**：标题行本身就是片段第一段——落点在首个正文段时标题行属未交付头侧，notice 如实报「节首至第 2 行未交付」，这是机械一致的行为不是特例（调用方手里本来就有标题）。
2. **children omitted 头侧判定**：`readSection` 的 children 标注加 `(!atEnd && piece.startOffset < startGlobal)` 一支。`atEnd` 时不触发，避免既有「已到节末尾」路径的 children 判定翻转。实际上落子节会被前提 ③ 分流，本支是防御性的（depth>0 且未来出现更宽松的入场语义时兜住）。
3. **落点只许在本节直接内容**：`sfl > directEndLine` ⇒ 找包含该行的最深子节，**不截头**从头给本节，notice 递该子节可抄把手（`sectionHint`），hint 分支优先用 `startHints`；`sfl` 落出 `lineRange` ⇒ in-band 失败信封（`businessFailure`），附本节把手与 outline hint。
4. **与 content_offset 同给**：offset 胜，notice 声明 start_from_line 未生效。
5. **散行区穿线**：`readPreamble` 路径同一套判定（落出散行区 ⇒ 失败信封；落点行 → 段首偏移），复用 `paragraphStartOffset`。
6. **search 下钻 hint 条件发射**：`handleSearch` 里属主节 `tokenEstimate > CONFIG.sectionTokenBudget` 时才用新增的 `sectionStartHint`（`line=N, start_from_line=N`），否则照旧 `sectionLineHint`——小节整节一跳拿全，不该教中途入场。

zod 校验 `int().min(1)`；JSON schema 属性顺序插在 `content_offset` 与 `path` 之间（handshake 冒烟按精确数组断言，已同步）。

## 3. ② 的修法（旧口径 → 新口径）

旧口径：`formatHits` 对**每个命中的第一个单元**（锚点行 + 命中行 + 前后各 context 行）无条件整体交付不过闸——`context=50` 命中 ≈193 码位宽行的巨节时，首单元 101 行 ≈59 KB 照发且 `truncated=false`，40 KB 承诺当场作废（backlog 探针实测 61,327 字节）。

新口径（`src/search/hitFormat.ts`）：

- 单元先拆成 `unitParts`（锚点 / 命中行 / 前侧上下文 / 后侧上下文，各行自带行号）；
- **必保件** = 锚点行 + 命中行：仅当连必保件都装不下且已印过命中（`shown > 0`）才停闸；首个命中的必保件必然装得下（单行 ≤200 码位截断后有界）；
- 上下文按**离命中行从近到远**贪心装入剩余预算（`budgetLeft`）：同距先前后后，装不下的宽行 `continue` 跳过而不是 break（近处一行超宽不堵死远处能装的行）——效果即「从外向内裁」；
- `printed` 只记真实印出的行：被预算裁掉的上下文不再误标已印（旧口径会让相邻命中单元误判这行已交付而跳过）。

复现语料：`tests/integration/search-actions.test.ts` 的 `WIDE_CTX_DOC`（150 行 ×193 码位、第 75 行唯一命中、`context=50`）——断言整次响应 ≤40960 字节、命中行与锚点完整、上下文被裁但没裁光、紧贴命中行的 74-/76- 必在。

## 4. 测试

- 新增 `tests/integration/p4-start-from-line.test.ts`（8 条）：基本中点入场（段首回退 + 截头 notice + 前段不交付）、落点在节首（无截头）、落点在首个正文段（标题行属头侧未交付）、落出本节（plain_text 信封 + 可抄坐标）、落进子节（不截头 + 子节把手 hint 真可调）、与 content_offset 同给（offset 胜）、散行区穿线（直读 + 落出散行区信封）、depth=1 中点入场（子节照常交付不标 omitted）。
- `search-actions.test.ts` 新增 P4 describe（2 条）：40 KB 闸修复复现（上节）、hint 条件发射（巨节带 start_from_line、小节不带）。
- `handshake.test.ts` S2：section 属性精确断言同步加 `start_from_line`。
- 全量：`npm test` 403 passed / 3 skipped；`npm run check` 8/8；`npm run check:perf` 全绿（动了 `src/search/` 呈现逻辑，条件门禁必跑）。

## 5. 顺带事项

- `eslint --fix` 顺手清了 `src/pipeline/structureParser.ts` / `structureScorer.ts` 里几条已不再必要的非空断言（TS 收窄改进后变成冗余），lint 告警计数回落到基线内（本批新代码引入的 max-lines/complexity 类告警被这波清理抵消），单独 `chore(lint)` 提交。
- 未做：backlog 验收 1 的「search 命中 → 拿到命中行内容的轮次/token 上限写进 AC」数值未拍（需批 C 实测台数据），行为正确性已由集成测试钉死。

## 6. 对抗审查补测（2026-10-04，agent-45 三洞复核）

审查报了三个测试洞，逐条复核后：**两洞坐实并补测（均做过变异验证：打变异红、还原绿），一洞经推导 + 暴力实证否掉**。

1. **「hitFormat 被裁行误标 printed」洞 —— 复核否了（死变异，场景不可达）**。推导：字节预算单调递减，行 r 在单元 1 被裁 ⟹ `rowBytes(r) > 当时剩余预算 ≥ 后续任何单元的可用上下文预算`，故被裁行在后续单元同样装不下，`printed` 标不标都不改变任何可达输出。实证：写一次性对照脚本（原实现 vs「被裁也标 printed」变异体，用完即删），3 份文档 × 1-3 条命中组合 × context 0-5 × maxBytes 1-400 共 **669,320 例，输出零差异**（2026-10-04 本机）。审查变异打不红不是测试洞，是变异本身不可观察。不补无法区分变异的摆设测试；改补该区域**可达且此前没钉**的去重承诺：相邻命中共享的上下文行只印一次（`tests/unit/hitFormat.test.ts`「相邻命中共享的上下文行只印一次」）。
2. **children omitted 头侧判定反方向 —— 坐实**。补 `tests/unit/sectionReader.test.ts`「续读切进子节之后：起点在截点之前的子节 omitted=true」：depth=1 + content_offset 落在子节一片段内部，断言子节一 omitted=true、子节二 omitted=false。变异验证：删掉 `piece.startOffset < startGlobal` 条件 → 该测试红；还原 → 绿。
3. **散行区 offset 优先 —— 坐实**。补 `tests/integration/p4-start-from-line.test.ts`「散行区 offset 优先」：preamble 文档 start_from_line 与 content_offset 同给，断言内容从头给（名片段在）+「以 content_offset 为准」notice + 无截头 notice。变异验证：删掉 preamble 分支的 offset 优先判断 → 红；还原 → 绿。
4. **过时注释清扫**：`tests/unit/hitFormat.test.ts` 头注释与「首单元无条件交付」用例名改为新口径（首单元锚点+命中行必保、上下文按预算裁），用例本体升级为钉新行为（maxBytes=1 + context=2 ⇒ 只剩锚点+命中行）。
