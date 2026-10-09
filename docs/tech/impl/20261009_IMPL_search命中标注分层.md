# IMPL：search 命中行标注分层（exact / partial / fuzzy）

日期：2026-10-09。方案与裁定见 [DESIGN search命中标注分层](../../design/20261009_DESIGN_search命中标注分层.md)（裁定 S1-S5）；来源内部审查「search 精确命中与模糊不分」。本文记实现要点与验证。

## 一、实现落点

| 文件 | 改动 |
| :--- | :--- |
| `src/search/searchIndex.ts` | `SearchHit.method` 类型 `"bm25" \| "fuzzy"` → `"exact" \| "partial" \| "fuzzy"`；`collectHits` 参数改 `layer`（主层/兜底），逐行统计命中词数（原「首个命中词 `break`」丢弃信息的写法删除），主层按 `matched === termSet.size` 分 `exact`/`partial`，兜底整层恒 `fuzzy` |
| `src/search/hitFormat.ts` | **零改动**——记号经 `method` 字段直接印进 `行号 方式: 原文`，档位选择上移到索引层后自然生效 |
| `src/server.ts` | search 工具描述补三种记号语义（裁定 S5：语义变了描述必须同步） |
| 测试 | `searchIndex.test.ts`（断言换档 + 新增分层对抗组）、`hitFormat.test.ts`（记号字符串与默认参换档）、`search-actions.test.ts`（`HIT_ROW` 正则 + 两处钉死字符串）、`m2-actions.test.ts`（一处钉死字符串） |

## 二、实现裁定与踩坑

1. **档位选择放索引层而非排版层**：hitFormat 拿不到查询词集（它只收 hits + index + opts），若在排版层分档就得把词数穿进 `HitFormatOptions`。改为 collectHits 在有行 token 集的现场直接定档，`method` 即印即用，零穿透。
2. **「全中」门槛用去重后的查询词集**：`termSet = new Set(terms)`，词数以集合大小计——查询词重复（`install install`）不抬高全中门槛（对抗测试钉死）。
3. **性能**：collectHits 从「首词命中即停」改为逐行统计全部命中词，代价是正分节每行多遍历词集几次（词数为个位数量级）。`npm run check:perf` 全绿（22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽，2026-10-09 实测），`searchIndex` 在 bench import 触发名单内属强制项。
4. **分层语义边界**：CJK 相邻双字命中长词（「走神」→「迷走神经」）落 `exact`——这与 DESIGN tags 切词篇 §一「『走神』命中『迷走神经』与 Grep 的子串命中性质相同」同口径（对标 Grep 的子串语义），由单测钉死防将来误改。
5. **命中计数（`matched=N/M`）不做**：唯一增量信息是「partial 中了几个」，拆词单查可得更强的确定性答案（每个词单独查都落 `exact`），且结果按相关度排序，2/3 自然排前。格式保持精瘦。
6. **行级判定而非节级**：BM25 分数是节级口径不变；分档只看「该行切出的词集 ∩ 去重查询词集」，反馈者要的存在性判断就是行级。

## 三、验证

- `npm run check` 全绿（11 项，2026-10-09）。
- `npm run check:perf` 全绿（同上）。
- 对抗测试（`searchIndex.test.ts` 命中标注分层组）：多词全中/部分中分档边界、查询词去重、子串语义钉死、确定性（同输入两次全等，既有用例保留）。
- 主仓提交：`029a06e`（DESIGN）→ `806bd45`（代码）→ 本篇（文档回写）。
