# DESIGN：outline 的 frontmatter 原文改为按需返回

> **交付状态：已完结，定稿日期 2026-11-16。** 查证：`git log 8c1453c..0939ceb`、定向测试、`npm run check:fast`。
> **2026-12-28 补充修订**：`fields` 超长单值截短与省略标注见 [DESIGN frontmatter 字段值截短与省略标注](20261228_DESIGN_frontmatter字段值截短与省略标注.md)（原 §四「不改 fields」仅指不删 fields，超长标量值现按码点与总字节封顶）。
> 日期：2026-11-16 · 状态：**已实现并审查收口；实现记录见 [IMPL outline 的 frontmatter 原文按需返回](../tech/impl/20261116_IMPL_outline的frontmatter按需返回.md)**
> 范围：`smart_read_outline` 响应里 `payload.frontmatter.raw` 的返回策略。不改解析、不改 section/search。

## 一、问题（2026-11-16 实测）

构造一份 120 行 sources 清单的文档，实测 `smart_read_outline`：

| 项 | 字节 |
| --- | ---: |
| 整份 payload | 4637 |
| 其中 frontmatter 原文 `raw` | 3454（占 74%） |
| 只留标量键值 `fields`（3 个字段） | 86 |
| 去掉 raw 后的 payload | 811 |

frontmatter 原文是每次 outline 的固定成本；对「浏览型」任务（只想知道有什么内容）纯属负担。

**反方证据（台账登记）**：有次深审反馈把「outline 带全量 frontmatter（含 sources 整串）」列为省了一趟读取的功臣——用户在 outline 层直接做「正文引用号 vs sources 清单」对账。对「对账审计型」任务，全量有用。

两种说法都成立，分歧变量是**任务类型**。所以不能一刀切删，也不能一刀切留。

## 二、拍板（2026-11-16 用户）

**默认不返回 frontmatter 原文，加一个参数按需取全量。** 浏览型默认省 74%；对账型显式要。

## 三、契约

1. `smart_read_outline` 新增可选布尔参数 `frontmatter_raw`，默认 `false`。
2. `payload.frontmatter` 结构保持 `{ fields, raw?, raw_omitted_chars }`：
   - `fields`：**始终返回**（标量键值，最多 20 个，单行值；今天的行为不变）。
   - `raw`：**仅当 `frontmatter_raw: true` 时返回**，仍受 `frontmatterRawCharLimit`（4000 字符）截断。
   - `raw_omitted_chars`：未交付的 frontmatter 原文字符数。语义统一为「全文长度 − 本次交付长度」：
     - `frontmatter_raw: false`（默认）→ 等于全文长度（全没给）。
     - `frontmatter_raw: true` 且未超限 → 0。
     - `frontmatter_raw: true` 且超限 → 被切掉的字符数。
   这样调用方即使没要原文，也能从 `raw_omitted_chars` 看出原文有多重，判断要不要再要。
3. 当 `raw_omitted_chars > 0` 时，响应 hint 增加一条可执行指引：要全量就带 `frontmatter_raw: true` 重取（或按行号读文头零散行）。指引必须是能直接照抄的调用形态。
4. 无 frontmatter 的文档：`payload.frontmatter` 仍为 `undefined`（与今天一致）。
5. section 与 search 不返回 frontmatter，本单元不改。

## 四、不做

- 不改 frontmatter 解析（`readFrontmatter` 的顶层标量口径、20 键上限不变）。
- 不改 `frontmatterRawCharLimit`（4000）本身。
- 不改 section / search 响应。
- 不把 `fields` 改成可选、不删 `fields`。
- 不新增除 `frontmatter_raw` 之外的参数或 payload 字段。

## 五、影响面

- `src/server.ts`：outline 的 `properties` 与 `argsSchema` 增加 `frontmatter_raw`（`z.boolean().optional()`）；工具描述按需补一句。
- `src/router.ts`：`frontmatterField` 接收 `includeRaw` 参数，按 §三 计算。
- 参数数量 14→16（当前 15，加 1 变 16）：更新 `tests/smoke/handshake.test.ts` 的 `parameterCount` 断言与「参数 description 非空/无 CJK」计数。
- 描述长度：工具级双闸（1500 码元 / 1900 字节）与参数级 1900 字节闸不变，新参数描述须在闸内。
- CLI：加 `--frontmatter-raw` 旗标（与 MCP 对齐）。
- 文档：README 双档 outline 参数与 frontmatter 说明、PRD outline schema；新建 IMPL。
- `payload_bytes` 会随 raw 默认不返回而下降——这是预期收益，不是缺陷；相关测试若钉死旧值需按新口径更新（但不得改成断言具体字节数，应断言结构）。

## 六、验收

1. 默认（不传 `frontmatter_raw`）：`payload.frontmatter` 不含 `raw`，`fields` 照常，`raw_omitted_chars` 等于原文长度。
2. `frontmatter_raw: true`：`raw` 返回，未超限时 `raw_omitted_chars=0`；超 4000 字符时按段落/行边界截断并报被切字符数。
3. 无 frontmatter 文档：`payload.frontmatter` 为 undefined（两种参数下都一样）。
4. `raw_omitted_chars > 0` 时 hint 含可照抄的 `frontmatter_raw: true` 调用形态。
5. 实测重 frontmatter 文档：默认响应显著小于 `frontmatter_raw: true` 的响应（数字进 IMPL，带测量时间）。
6. 参数计数 15→16 同步；三个工具描述双闸与新参数描述闸全绿。
7. CLI `--frontmatter-raw` 与 MCP 输出一致。
8. `npm run check`、`check:perf`、`check:full` 全绿；独立对抗审查后收口。
