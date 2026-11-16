# DESIGN：search 命中行区域归属标注

> **交付状态：已完结，定稿日期 2026-11-16。** 查证：`git log 99ada66..1fd0608`、定向测试、`npm run check:fast`。
> 日期：2026-11-16 · 状态：**已实现并审查收口（2026-11-16）**
> 范围：`smart_read_search` 的命中呈现。只加区域标签行，不改召回、排序、命中行本身格式。
> 实现记录见 [IMPL search 命中区域标注](../tech/impl/20261116_IMPL_search命中区域标注.md)。

## 一、问题（2026-11-16 实测）

`smart_read_search` 命中行输出形如 `行号 exact: 原文`。章节内的命中前面会印锚点行（如 `# 第一节 {9-16}`），但**frontmatter 里和正文前散行的命中没有任何归属说明**，看起来和章节内命中一样。实测：

```text
4 exact:   - "目标词在 frontmatter 里"      ← 看不出是 frontmatter
7 exact: intro 目标词 在正文前散行。          ← 看不出是正文前散行
# 第一节 {9-16}
11 exact: 正文里也有目标词。                  ← 有锚点，知道属于该节
```

做「来源核对」（某词出现在 frontmatter 清单还是正文）的人，只能靠行号大小和内容猜。

## 二、拍板（2026-11-16 用户）

**方案 A：只给没有章节归属的命中补一行区域标签**，章节内命中靠现有锚点、保持不动。

```text
[frontmatter]
4 exact:   - "目标词在 frontmatter 里"
[preamble]
7 exact: intro 目标词 在正文前散行。
# 第一节 {9-16}
11 exact: 正文里也有目标词。
```

- 命中行本身格式 `行号 方式: 原文` **一字不改**（它们仍是可照抄的定位凭据）。
- 只新增两类独立标签行：`[frontmatter]`、`[preamble]`。
- 同一区域内连续命中只印一次标签；区域切换时再印。章节锚点行照旧。

## 三、契约

1. 区域判定（**仅对正常结构文档**——存在标题、整份文件没有被降级成单个 chunk）：
   - 命中行落在 frontmatter 块内 → `[frontmatter]`。
   - 命中行在首个标题之前、且在 frontmatter 之外 → `[preamble]`。
   - 命中行归属于某章节 → 沿用现有锚点行，不印 `[section]` 标签（现有锚点已表达）。
   - **退化档例外**：文档只有 frontmatter、无正文时，`indexAsChunks` 用 `{1, lineCount}` 单个 chunk 覆盖全文，frontmatter 行归属于该 chunk（`structure_level=paragraphs`），整份文件就是一个块、没有「章节内外」可分，**不印 `[frontmatter]`**；命中行仍可照抄下钻（section 返回该 chunk）。这是有意取舍，非缺陷——与 §五「`lineOwner` 无该行才算无章节归属」的判据一致（这些行确实有 chunk 属主）。
2. 标签只是一行纯文本，不带行号、不是定位凭据；不要让它被误抄进 section 调用。
3. 输出仍是纯文本（CLI）与 MCP 的 `payload.results` 文本；标签进入该文本，故 README/PRD 的 results 形态说明要同步。
4. 不改 `total_hits` / `shown_hits` / `truncated` / 40KB 预算 / 聚焦取窗 / context。
5. 不改召回与排序；标签不参与打分。
6. 代码块区域（第四态）本轮不做（登记为后续）。

## 四、不做

- 不给每条命中行加前缀（那是方案 B，已否决）。
- 不新增查询参数（不要 region 过滤）。
- 不改命中行 `行号 方式: 原文` 的格式。
- 不改 section/outline。
- 不重排命中顺序。

## 五、落点

- 需要在解析产物里记录 frontmatter 块的**行区间**（当前 `ParsedDoc` 有 `frontmatterRaw` 但没有起止行）。在 `structureParser` 里从 yaml 节点的 `position` 取起止行，存进 ParsedDoc（内部字段，不进 payload）。
- 命中渲染处（`src/search/hitFormat.ts` 附近）：在既有「按章节锚点分组」的逻辑里，为无 owner 的命中行按其行号落入 frontmatter 区间 / 其余前置区，输出 `[frontmatter]` / `[preamble]` 标签行。
- 判据：`lineOwner` 无该行 → 无章节归属；再看是否落在 frontmatter 区间。**退化档例外**：只有 frontmatter、无正文的文档被 `indexAsChunks` 用单个 chunk 覆盖全文，frontmatter 行有 chunk 属主 ⇒ 无归属判据不成立 ⇒ 不印 `[frontmatter]`（整份文件即一个块，无「章节内外」可分）。

## 六、验收

1. frontmatter 命中：其前印 `[frontmatter]`，命中行本身格式不变。
2. 正文前散行命中：其前印 `[preamble]`。
3. 章节内命中：维持现有锚点行，不出现 `[section]` 标签。
4. 同一区域连续多命中只印一次标签；从 frontmatter 切到 preamble 再切到章节锚点时，标签/锚点各自正确出现。
5. 无 frontmatter 文档：不出现 `[frontmatter]`；有前置散行命中时出现 `[preamble]`。
6. 命中行仍可原样抄进 `smart_read_section`（回归断言：抄命中行的 section_line 能读到）。
7. CLI 与 MCP 的 results 文本一致（逐字节）。
8. `npm run check`、`check:perf`、`check:full` 全绿；独立对抗审查（跨模型）后收口。
9. 文档：README 双档 results 形态说明、PRD search 输出说明；新建 IMPL。
