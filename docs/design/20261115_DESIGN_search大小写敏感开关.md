# DESIGN：search 增加 case_sensitive 可选开关

> **交付状态：已完结，定稿日期 2026-11-16。** 查证：`git log 81c2d3a..1645ce4`、定向测试、`npm run check:fast`。
> 日期：2026-11-15 · 状态：**已实现并审查收口（2026-11-16）**
> 范围：`smart_read_search` 新增一个可选布尔参数。默认行为一字不改。

## 一、拍板

2026-11-15 用户拍板：搜索增加**可选开关** `case_sensitive`，让调用方按需区分大小写。默认 false，维持现有「一律不分大小写」行为。

选它而不选查询语法记号的理由：显式参数看得见、报错好解释；代价是参数表从 14 项变 15 项，schema、描述、README、PRD、CLI 与测试要同步。

## 二、内存与索引：不改

索引里本来就存着整份原文（`SearchIndex.source`），行级命中判定是从原文重新切词比对（`src/search/searchIndex.ts:153`）。因此区分大小写**不需要另存一份大写原文，不增加索引内存**，也不改索引结构。

底层候选筛选仍走小写索引（小写是大写的超集，不会漏候选），只在行级判定时按原样比一遍。

## 三、语义

1. `case_sensitive` 为可选布尔，默认 `false`。缺省、`false` 时行为与今天逐字节一致。
2. `case_sensitive: true` 时：
   - 查询词与命中行都按**原样大小写**切词比对；一个查询词必须在行内以相同大小写出现才算命中。
   - 多词查询沿用现有 exact/partial 口径：全部词都在则 `exact`，只有部分在则 `partial`。
   - **关闭英文拼写容错兜底层**（fuzzy）。理由：容错层的候选来自大小写折叠后的词表，与「必须一样的大小写」自相矛盾；区分大小写本身就意味着要精确拼写。
3. 对 CJK 无影响：中文没有大小写，过滤条件恒成立。
4. `case_sensitive` 不改变 `context`、`limit`、命中行聚焦、40 KB 预算、`total_hits`/`shown_hits` 的口径，只改变哪些行算命中。
5. 与 `doc_version` 无关：search 仍不接收版本戳，多传仍是 strict -32602。

## 四、实现落点

1. `src/search/tokenizer.ts`：新增保留大小写的切词函数（现有 `tokenize` 内部先 `toLowerCase` 再匹配，需要一份不折叠的等价实现，复用同一 `TOKEN_RE`）。
2. `src/search/searchIndex.ts`：`runSearch` 增加可选参数 `caseSensitive`。为 true 时：
   - 查询词用保留大小写切词；
   - 行级判定用保留大小写切词比对；
   - 跳过 fuzzy 兜底层。
   候选打分仍用现有小写 `tf`，排序不变。
3. `src/server.ts`：`smart_read_search` 增加 `case_sensitive` 属性（boolean，默认 false）与英文描述；`argsSchema` 增加严格布尔校验。
4. `src/cli/`：增加 `--case-sensitive` 旗标，映射到该参数（CLI 与 MCP 能力对齐）。
5. 描述长度：工具级 description 不动（1500 码元 / 1900 字节双闸）；新参数描述须在 1900 字节内。

## 五、不做

- 不改默认行为、不改索引结构、不增加内存占用。
- 不加查询语法记号或第二个开关。
- 不改 `context` / `limit` / 预算 / 聚焦 / 统计口径。
- 不改其他两个工具。
- 不为 CJK 添加任何按大小写的特殊处理。

## 六、验收

1. 默认（不传、`false`）：现有 search 集成测试全绿，输出与今天逐字节一致。
2. `case_sensitive: true`：只命中大小写完全一致的行；同一行仅大小写不同则不命中。
3. 多词：全部词大小写一致命中为 `exact`，部分为 `partial`。
4. `case_sensitive: true` 时不触发 fuzzy 兜底（零命中就返回空 + 建议，不返回拼写变体）。
5. CJK 查询在两种模式下结果一致。
6. 参数计数从 14 变 15；握手测试的参数非空/无 CJK/契约断言同步更新，且新参数在 1900 字节内。
7. CLI `--case-sensitive` 与 MCP 行为一致（对照断言）。
8. `npm run check`、`npm run check:perf`、`npm run check:full` 全绿；独立对抗审查后收口。

## 七、交付顺序

1. 本 DESIGN 获批准。
2. 实现 + 测试 + 文档同步（README 双档 §3、PRD 的 search schema、AGENTS 若提及参数数则同步）。
3. 新建 IMPL，回填本 DESIGN 指针。
4. 独立审查、收口、台账归档。

## 八、实现落地

实现记录见 [IMPL search 大小写敏感开关](../tech/impl/20261116_IMPL_search大小写敏感开关.md)。
