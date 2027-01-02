# DESIGN：frontmatter 字段值截短与省略标注

> **交付状态：已完结，定稿日期 2026-12-29。** 查证：`git log c1b9d15..HEAD`、`pnpm run check`、`pnpm run build`、`pnpm exec knip` 与双路独立对抗复审（Kimi + Codex）。
> 日期：2026-12-28 · 状态：**已实现并完成双路对抗复审收口（见 [IMPL 第一批合并加固](../tech/impl/20261222_IMPL_第一批合并加固.md) §6）**
> 范围：`smart_read_outline` 响应中 `payload.frontmatter.fields` 的单值限长、总字节封顶与省略标注。不改变 `frontmatter.raw`、`raw_omitted_chars`、section 或 search 的既有契约。

## 一、问题与动机

`readFrontmatter` 仅限制了最多提取 20 个顶层标量键，没有限制单个字段值或整块 `fields` 的体积。实测构造含单个 45,000 字节 `title` 字段的文档调用 `smart_read_outline`（即便默认不返回 `raw`）：

1. 在引入最终整响应硬闸前，`outline` 即使清空目录正文仍返回 46,019 字节，击穿 40,960 字节预算；
2. 在引入最终整响应硬闸后，`outline` 虽不再越闸，但整份目录退化为无 `payload` 的报错响应，调用方因为一个超长 metadata 字段连文档目录都拿不到。

`fields` 的产品定位是供调用方快速判断文档相关性的轻量标量线索，原文查看已有 `frontmatter_raw=true` 与文头零散行 `smart_read_section(..., section_line=1)` 两条通道。单个超长字段值不应挤掉整个目录。

不做：

- 不改变 `frontmatter_raw` 参数语义与 `frontmatterRawCharLimit`（4000 字符）截断规则。
- 不改变 `raw_omitted_chars` 的定义（仍为原文全长减去本次交付的 `raw` 长度，两本账不混记）。
- 不删 `fields`，也不要求未截短的正常文档增加冗余字段。
- 不引入新的外部依赖或工具入参。

## 二、阈值与契约

在 `src/config.ts` 新增三项常量（单一来源）：

| 常量 | 取值 | 依据 |
| --- | ---: | --- |
| `frontmatterFieldValueMaxChars` | `200` | Unicode 码点上限，与 `sectionMetaTitleChars` / `searchHitLineChars` 同尺，覆盖常规标题、摘要、标签等短标量 |
| `frontmatterFieldKeyMaxChars` | `120` | Unicode 码点上限，与 `sectionIdSlugMaxChars` 同尺；超长异常键名不改写键名，直接整键省略并计数，留给原文通道 |
| `frontmatterFieldsMaxBytes` | `4096` | `JSON.stringify(fields)` 的 UTF-8 字节总帽；防止 20 个高转义/长字段叠加仍挤占 40 KB 目录主窗 |

### 出口规则

1. **单值截短**：对每条进入 `payload.frontmatter.fields` 的标量值，使用 `src/util/text/codePoints.ts` 按 Unicode 码点计数与截取（不按 UTF-16 切半代理对）。
   - 码点数 ≤ `200`：原样返回，无任何标记。
   - 码点数 > `200`：保留前 `200` 码点并追加可见后缀 `...(omitted <N> code points)`（`<N>` 为该字段省略的码点数），同时将 `<N>` 累入 `fields_omitted_chars`。
2. **总字节与异常键名封顶**：按解析顺序逐键装入输出对象；键名超过 `120` 码点，或加入该键值后 `JSON.stringify(out)` 的 UTF-8 字节超过 `4096` 时，整键省略并累加 `fields_omitted_count`（不篡改键名，也不在单值已截短后静默丢字）。
3. **`payload.frontmatter` 结构（向后兼容）**：
   - 未发生任何字段截短或省略时：保持 `{ fields, raw?, raw_omitted_chars }`，**不新增字段**，不增加正常文档开销。
   - 存在截短字段值时：新增可选字段 `fields_omitted_chars`（已保留字段合计省略的码点数，> 0 时出现）。
   - 存在整键省略时：新增可选字段 `fields_omitted_count`（未装入 `fields` 的字段个数，> 0 时出现）。
4. **结构化交付诊断**：
   - 新增结构化交付事实 `outline.frontmatterFieldsTruncated`（记录被截短字段数、合计省略码点数、超长键名省略数与字节预算省略数，以及 `rawReturned` / `rawOmittedChars` / `rawOmittedByBudget`），由 `src/deliveryDiagnostics.ts` 渲染为英文 `notices`。
   - 文案按真实原因分别归因（超 120 码点键名限制 vs 4096 字节总帽），不把超长键名误报为字节预算；指引按是否已请求/交付原文分态给出可执行调用（已传 `frontmatter_raw=true` 但被 4000 字符截断或整响应预算兜底省略时，均改指 `smart_read_section(..., section_line=1)`，不发空操作建议）；CLI stdout 只输出目录，不向 stderr 透传该内部字段截短公告。
5. **目录照常返回**：字段截短在组装 `outline` 之前完成，45,000 字节单字段值或 18 个高转义超长字段的文档，`smart_read_outline` 均成功返回目录正文且整次响应稳在 40,960 字节硬闸内。

## 三、不变式与验收

1. **旧例红 / 新例绿**：
   - 单字段 45,000 字节 `title` 的文档：改前报错且无目录；改后 `error` 为空、目录照常返回、`fields.title` 以 `...(omitted 44800 code points)` 结尾、`fields_omitted_chars === 44800`、`notices` 含省略说明，整响应 ≤ 40,960 字节。
   - 18 个高转义长字段（`final-response-gate.test.ts` 的 `HUGE_FM`）带 `frontmatter_raw: true`：改后目录照常返回且整响应 ≤ 40,960 字节（原最小硬回退仍由独立超大 `anchorNotice` 用例覆盖，不降覆盖率）。
2. **Unicode 边界**：含 205 个 emoji 代理对的字段值，前 200 码点完整无孤立代理对（`isWellFormed()` 为真），后缀标明 `omitted 5 code points`、`fields_omitted_chars === 5`。
3. **总字节与超长键名封顶**：20 个 200 码点高转义字段或超长键名（> 120 码点），`JSON.stringify(fields)` 字节 ≤ `4096`，`fields_omitted_count > 0`，目录照常返回。
4. **相邻合法样本零退化**：字段值恰好 200 码点的文档不截短、不出现 `fields_omitted_chars` / `fields_omitted_count`、不追加截短 notice。
5. **契约与描述闸**：`src/server.ts` 的 `frontmatter_raw` 参数描述同步更新，三工具描述仍满足 1500 UTF-16 码元 / 1900 UTF-8 字节双闸；参考手册中英文版、PRD 及修订历史同步更新。

## 四、实现落点

- `src/config.ts`：新增三项常量。
- `src/orchestrate/docLoad.ts`：`frontmatterField`（或拆出独立纯函数）执行单值截短、总字节封顶与统计输出。
- `src/deliveryDiagnostics.ts`、`src/orchestrate/outline.ts`：挂载并渲染 `outline.frontmatterFieldsTruncated` 交付事实。
- `src/server.ts`：更新 `frontmatter_raw` 参数描述（插值 `CONFIG`）。
- `tests/integration/final-response-gate.test.ts` 与定向集成/单测。
- 文档同步：`docs/reference.md`、`docs/reference.zh-CN.md`、`docs/prd/20260914_PRD_结构感知渐进式文档阅读.md`、`docs/prd/20260914_PRD_修订历史.md`、IMPL 记录（见 [IMPL 第一批合并加固](../tech/impl/20261222_IMPL_第一批合并加固.md) §6）。
