# DESIGN：outline 教学样例改为按需开关 include_hints

> **交付状态：已完结，定稿日期 2026-11-17。** 查证：`git log 3088ab7..9c446ca`、定向测试、`npm run check:fast`。
> 日期：2026-11-17 · 状态：**已实现并审查收口（2026-11-17）**
> 范围：`smart_read_outline` 新增一个布尔参数，控制是否附固定教学样例。不动功能型 hint、不动 section/search。
> 落地记录见 [IMPL outline 提示按需开关](../tech/impl/20261117_IMPL_outline提示按需开关.md)（2026-11-17 实现）。

## 一、问题（2026-11-17 实测）

`smart_read_outline` 每次响应都在 `next_actions_hint` 尾部附两条固定教学样例：

```
smart_read_section(section_line=1, depth=0, path="<file>", doc_version="<stamp>")
smart_read_search(query='<keywords_or_question>', path="<file>")
```

实测这两条共 303 字节，占整响应 8%～17%（路径越长占比越高）。一次会话约 20 次 outline 就重复付 20 遍。

## 二、为什么不是「精简」或「降频」

- **精简成占位符模板**：会破坏「照抄即用」——hint 的价值就是能原样复制去调用（尤其 `doc_version`），换成 `<path>` 占位符即不可执行。本单元明确不改 hint 的内容正确性。
- **降频（进程内记住已教过）**：需要在无状态架构里新增「已教学」状态，违反零状态原则。

## 三、拍板（2026-11-17 用户）

**加一个可选参数 `include_hints`，默认 `false`（默认不附教学样例）**；调用方若要样例，显式传 `true`。让模型自己按能力决定要不要，既不破坏照抄、又不需要任何记忆。

## 四、契约

1. `smart_read_outline` 新增 `include_hints?: boolean`，默认 `false`。
2. `include_hints=false`（默认）：**不附**固定教学样例（即现 `outlineHints` 的 section 样例与 search 样例，及 entries 为空时的 `searchHint`）。其余 hint 一律保留：
   - 大纲续读游标 `outlineFromLineHint`（truncated 时，功能必须）；
   - frontmatter 补取 `frontmatterRawHint` / 超限改指文头零散行的 `frontmatterTruncatedHint`（功能必须）；
   - 折叠展开 `unfoldHint`（功能必须）。
   若这些功能 hint 都没有，`next_actions_hint` 整体省略（省到底）。
3. `include_hints=true`：行为与今天一致，附两条教学样例。
4. **首窗格式说明 notice（「Outline format: …」等）不受本开关影响，照旧**——它是响应自解释的一部分，不是"抄去调用"的样例，且只在首窗出现一次。
5. 只作用于 outline。section/search 响应里的 hint 本轮不动（它们也带教学性质样例，另议；本轮聚焦被反馈的 outline）。
6. 工具级 description 与参数 description 用英文写清默认值与用途（默认不附样例；需要可直接抄的调用样例时传 true）。工具级守 1500 码元/1900 字节，参数级守 1900 字节；参数总数 16→17。
7. CLI 不受影响（CLI 只打印 payload 文本，不打印 next_actions_hint）。

## 五、不做

- 不删、不改任何 hint 的内容（当 `include_hints=true` 时样例逐字不变）。
- 不动功能型 hint 的存在条件。
- 不加任何跨调用状态。
- 不动 section/search 的 hint。
- 不改首窗 notice。

## 六、影响面

- `src/server.ts`：outline 的 properties/argsSchema 增加 `include_hints`（`z.boolean().optional()`），描述说明默认 false。
- `src/router.ts`：outline 组装 hint 处，按 `args.include_hints === true` 决定是否 push 教学样例（第 712-716 行那段）。
- `tests/smoke/handshake.test.ts`：参数计数 16→17，新参数纳入非空/无 CJK/契约检查。
- 文档：README 双档 outline 参数与 hint 说明；PRD outline schema 与 AC-1 相关表述（改为「教学样例按需、默认不附；冷启动依赖工具描述与 instructions」）；新建 IMPL。

## 七、验收

1. 默认（不传 / `include_hints:false`）：普通文档 `next_actions_hint` 不含 section/search 教学样例；若还有功能 hint 则只含功能 hint，否则整体省略。
2. `include_hints:true`：两条教学样例出现，内容与今天逐字一致。
3. 两种取值下，truncated 文档仍带续读游标 hint、折叠文档仍带展开 hint、frontmatter 未交付仍带补取 hint（功能 hint 不受开关影响）。
4. 首窗格式说明 notice 两种取值下都在。
5. 参数计数 16→17 同步；工具级/参数级描述双闸全绿；真实 tools/list 复核。
6. `npm run check`、`check:perf`、`check:full` 全绿；跨模型独立审查后收口。
7. README/PRD 口径与实现一致；记录「默认不附样例、冷启动靠工具描述」这一取舍。

## 八、交付顺序

1. 本 DESIGN 获批准。
2. 实现 + 测试 + 文档同步。
3. 新建 IMPL，回填指针。
4. 跨模型独立审查、收口归档。
