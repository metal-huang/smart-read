# SmartRead MCP — DESIGN：M4 search 与大纲 tags

版本：v1.0（2026-09-25）｜ 类型：DESIGN（快照，方案裁定；校准值与踩坑另见 IMPL，进度跑 `npm test` 现查）
关联：[PRD](../prd/20260914_PRD_结构感知渐进式文档阅读.md)（AC-4）｜ [DESIGN M2.5](20260921_DESIGN_token经济与结构保真修订.md)（§10 裁定表）｜ [BACKLOG 三批计划](../backlog/20260925_BACKLOG_M3M4剩余功能三批计划.md)

本文来源：批 B（search 本体）四条裁定的对齐结果。search 是 M4 最大一块，也是与 Grep 竞争的核心差异化工具。

---

## 1. 产品定位

search 对标的是 Grep，不是向量检索。Grep 的强项是全文扫、精确命中、行号直达；弱项是不知道文档结构、命中了不知道在哪个章节、自然语言查不了、中文分词烂。

search 的差异化：**结构感知**（命中带章节路径 + 可以直接下钻）+ **词法智能**（BM25 排名、CJK bigram、模糊兜底）。

五家 Agent 内容搜索工具（Claude Code/opencode/pi/dsh/Codex）全是固定条数截断 + 文档序，无一家做相关度排序。BM25 排名是我们跟 Grep 的核心差异。

---

## 2. 裁定总表

| # | 议题 | 选项 | 裁定 | 影响面 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **search 结果上限与排序** | (a) 固定上限不翻页；(b) 行号游标翻页；(c) 偏移量翻页 | **(a) 固定上限不翻页**——上限 100 条，按 BM25 相关度降序，带 `total_hits`，截断提示"Refine query for more specific results"。依据：五家全是固定条数截断；单文档场景 100 条几乎用不到；真需要更多就换关键词 | PRD §3.1.3、router.search、config |
| 2 | **search 返回格式** | (a) JSON 数组；(b) Markdown 文本（Grep 风格行号前缀）；(c) CSV 行式 | **(b) Markdown 文本**——与大纲格式一致。每个命中一节：章节标题行（含起始行尾注）+ 元信息行（`L命中行 \| score_method`）+ 上下文（Grep 风格：命中行 `:`、上下文行 `-`）。依据：大纲已是 Markdown 文本，search 保持同一形态；Grep 风格行号前缀是业界惯例 | PRD §3.1.3、router.search、outlineRender |
| 3 | **BM25 参数与三层策略** | k1/b 取值、BM25 与 fuzzy 是否混合打分 | **k1=1.2, b=0**——k1 取 Elasticsearch 8.x/Lucene 9+ 默认值；b=0 因单文档场景章节长度差异是结构特征非噪声，不惩罚长章节。三层策略：**先 BM25，没命中再 fuzzy 兜底，不混合打分**——`score_method` 标清楚 `bm25` 或 `fuzzy`，Agent 自己判断信不信。混合打分会让 `score_method` 失去意义 | PRD §3.1.3、config、search 实现 |
| 4 | **大纲条目高频词 tags** | (a) 同批做；(b) 拆开做 | **(a) 同批做**——与 search 共用 BM25 索引，一次建好两边用。tags 限制：**最多 5 个，每个最长 20 字符，按词频排序取 top 5**。大纲行格式变为 `## 2.1 安装 {41-48 0 392} [npm, install, 配置]` | PRD §3.3、outlineRender、search 实现 |

---

## 3. 返回格式示例

```
## 三、四工具契约速查 {112-128}
L119 | bm25

118-| `smart_read_status` | — | `session_id` | 会话内文档清单、各自焦点与已读章节、缓存命中/重建/淘汰计数 |
119:| `smart_read_search` | `query` | `session_id`、`path` | **尚未交付**（M4），现在只回一句占位说明 |
120-

## 五、还没交付的（别等，也别当 bug 报） {173-185}
L177 | fuzzy

176-| :--- | :--- |
177:| `smart_read_search` | 占位响应，功能在 M4（词法三层：BM25 + CJK bigram + 模糊兜底） |
178-| 本地遥测（`telemetry.enabled` + JSONL 落盘 + 分析报告） | 已落地（裁定 13）...
```

每个命中：
- 章节标题行：`## 标题 {起始行-结束行}`（和大纲格式一致，Agent 可直接 `read_section(line=X)` 下钻）
- 元信息行：`L命中行 | score_method`
- 上下文：Grep 风格，命中行 `:`，上下文行 `-`

---

## 4. 入参 schema

```json
{
  "query": { "type": "string", "description": "关键词或自然语言问题" },
  "path": { "type": "string", "description": "可选。指定则搜索该文档（并设为会话焦点）；不传则搜索当前焦点文档" },
  "session_id": { "type": "string", "description": "可选，用于延续会话状态" },
  "limit": { "type": "number", "description": "可选，最大返回条数，默认 100" }
}
```

required 只有 `query`。

---

## 5. 词法三层策略

1. **BM25**：词法精确匹配（英文按词、中文按 bigram），k1=1.2, b=0
2. **CJK bigram**：中文双字滑窗补偿（"安装"切成"安-装"、"装-置"）
3. **fuzzy**：拼写变体兜底（编辑距离）

先 BM25，没命中再 fuzzy 兜底，不混合打分。`score_method` 标清楚是哪种命中。

---

## 6. 大纲 tags

大纲每行尾注后追加高频词 tags：

```
## 2.1 安装 {41-48 0 392} [npm, install, 配置]
```

限制：最多 5 个 tags，每个最长 20 字符，按词频排序取 top 5。

与 search 共用 BM25 索引，一次建好两边用。

---

## 7. 不做的事

- **向量搜索**：v2 再做，v1 词法三层够用
- **跨文档搜索**：v1 不做（渐进式披露的最小信息集原则）
- **混合打分**：BM25 和 fuzzy 不混合，`score_method` 标清楚即可

---

**DESIGN 结束。**
