# IMPL：outline 的 frontmatter 原文按需返回

> 日期：2026-11-16 · 对应 DESIGN：[20261116_DESIGN_outline的frontmatter原文按需返回](../../design/20261116_DESIGN_outline的frontmatter原文按需返回.md)（主仓 `8c1453c`，用户 2026-11-16 批准实现）
> 范围：`smart_read_outline` 新增一个可选布尔参数 `frontmatter_raw`（默认 `false`）。`payload.frontmatter` 结构仍是 `{ fields, raw?, raw_omitted_chars }`：`fields` 始终返回；`raw` 仅在 `frontmatter_raw: true` 时返回且仍受 `frontmatterRawCharLimit`（4000 字符）截断；`raw_omitted_chars` 语义为「全文长度 − 本次交付长度」。不改 frontmatter 解析口径、不改 4000 上限、不改 section/search、不删 `fields`、不加其它参数/字段。

## 一、落地清单

| 文件 | 改动 |
| :--- | :--- |
| `src/types.ts` | `OutlineArgs` 增加 `frontmatter_raw?: boolean`（含语义注释） |
| `src/router.ts` | `frontmatterField(p, includeRaw)` 增参：false ⇒ 只给 `fields`、`raw_omitted_chars = 原文全长`；true ⇒ 给 `raw`（按 `lastIndexOf("\n", limit)` 截断）+ 被切字符数。`handleOutline` 从 `args.frontmatter_raw === true` 取 `includeFrontmatterRaw`，经 `outlineEnvelope` 的入参 `frontmatterRaw` 透传；`raw_omitted_chars > 0` 时向 `next_actions_hint` push 一条 `frontmatterRawHint` |
| `src/envelope.ts` | 新增 `frontmatterRawHint(path)`：`To receive the frontmatter raw text, call smart_read_outline(path="…", frontmatter_raw=true)`——`path` 走 `qPath`（displayPath 反斜杠安全化），照抄即可成功 |
| `src/server.ts` | outline 的 `properties` 增加 `frontmatter_raw`（`type: boolean, default: false`）与英文参数描述；`argsSchema` 增加严格布尔 `z.boolean().optional()`。工具级描述未加句（参数描述承接填参契约，工具描述维持 WHEN/优先性聚焦，见 §2.4） |
| `src/cli/args.ts` | 新增布尔开关 `--frontmatter-raw`（出现即 true，支持 `=true/false`），映射 MCP 的 `frontmatter_raw`；`FlagKey`/`FLAG_TO_KEY`/`KEY_TO_FLAG`/`BOOLEAN_FLAGS`/`ALLOWED_FLAGS.outline`/`USAGE`/`CliOptions` 同步 |
| `src/cli/main.ts` | `runOutline` 把 `frontmatterRaw` 映射成 `frontmatter_raw` 传给共享 `handleOutline` |
| `tests/smoke/handshake.test.ts` | 参数计数 15→16；`propsOf` outline 加 `frontmatter_raw`；参数契约表补 `frontmatter_raw`；「15 处」改「16 处」 |
| `tests/integration/m2-actions.test.ts` | frontmatter 用例改为「默认不返原文 / `frontmatter_raw:true` 返原文」两态；超限用例改用 true 并保留「给回+欠=全长」关系断言；`raw_omitted_chars>0` 断言 hint 含 `frontmatter_raw=true`；无 frontmatter 在两种参数下均 undefined |
| `tests/unit/cliArgs.test.ts` | 新增 `--frontmatter-raw` 布尔开关单测（映射、`=false`、不消费下一 token、非 true/false 拒、重复拒、跨动作拒） |
| `tests/integration/cli-actions.test.ts` | 新增 `--frontmatter-raw` 与 MCP 对照：接受并逐字节一致、不改变 outline 文本、`=false` 等价缺省、不属 section |

`AGENTS.md` 未硬编码参数数量，无需改动（其 §2.1 只钉工具集三件套）。

## 二、关键实现裁定

### 2.1 默认不交原文，`raw_omitted_chars` 仍报「全文长度 − 交付长度」

设计 §三-2 要求「调用方即使没要原文，也能从 `raw_omitted_chars` 看出原文有多重」。故 `includeRaw=false` 时不是把 `raw_omitted_chars` 置 0，而是等于 `frontmatterRaw.length`（全没给）。`includeRaw=true` 且未超限 ⇒ 0；超限 ⇒ 被切数。三种态由同一公式 `原文全长 − 本次交付字符数` 统一，测试按「`raw.length + raw_omitted_chars === 原文全长`」反向钉死（非断言具体字节数）。

### 2.2 无 frontmatter 文档两种参数下都 undefined

`frontmatterField` 顶部守卫 `if (!p.frontmatterRaw && !p.frontmatter) return undefined;` 先于 `includeRaw` 分支——无文档头时（`p.frontmatter` 与 `p.frontmatterRaw` 皆空）无论 `includeRaw` 真假都返回 `undefined`，`payload.frontmatter` 字段整体缺席、不给空壳。验收 3 与 DESIGN §三-4 由此闭合。

### 2.3 `raw_omitted_chars > 0` ⇒ 一条可照抄的补取 hint

`outlineEnvelope` 内一次算出 `frontmatter` 出口，既进 `payload`，也据此决定 hint：`frontmatter !== undefined && frontmatter.raw_omitted_chars > 0` 时才补提示。**（2026-11-16 `0939ceb` 改判：原实现不分态，统一 push `frontmatterRawHint`；现按是否已交付 `raw` 分两态）** 默认态（`raw` 未交付，原文全长 > 0）push `frontmatterRawHint`——`path` 用本文档真实绝对路径（非伪造占位），照抄 `smart_read_outline(path="…", frontmatter_raw=true)` 即成功；`true` 超限态（`raw` 已交付但仍 `raw_omitted_chars>0`）改 push `frontmatterTruncatedHint`——说明超 4000 上限按行边界截断、指引 `smart_read_section(section_line=1, …)` 按行号读文头零散行；`true` 未超限态（omitted=0）不补。

### 2.4 工具级描述不加句

DESIGN §五提「工具描述按需补一句」，但 AGENTS §2.1（裁定 33）要求工具 description 以 WHEN/优先于谁/何时不用为主，不退回完整 API 说明书；参数级 description 才是填参契约的归属。故 `frontmatter_raw` 的填参语义全部落在参数 description（§三实测 480 字节，远在 1900 闸内），工具级描述一字未改，双闸维持不变。

### 2.5 CLI 布尔开关与「一致」口径

`--frontmatter-raw` 是值-less 开关：出现即 true，不消费下一个 token；支持 `--frontmatter-raw=true/false`；取值非 true/false 按用法错误拒（退出码 2）；只属 outline 动作，其它动作按「does not apply」拒。CLI 只打印 `payload.structure.outline`，frontmatter 原文不在 stdout 上——所以 CLI 与 MCP 的「一致」表现为：同 flag 下 CLI 的 stdout 与 MCP `handleOutline({frontmatter_raw:true})` 的 `structure.outline` 逐字相同，且 outline 文本不因该 flag 改变（原文只影响 `payload.frontmatter`，不碰目录）。旗标透传到共享 handler 由 `cliArgs` 单测（parseArgs → `frontmatterRaw`）与 `runOutline` 映射代码共同保证。

## 三、参数与工具描述长度（实测）

测量时间 2026-11-16（工作区 HEAD `8c1453c` + 本 IMPL 改动未提交状态）；用真实 `tools/list`（`InMemoryTransport` + `createSmartReadServer`）逐条量 `description.length`（UTF-16 码元）与 `Buffer.byteLength(..., "utf8")`。

工具级（双闸：1500 码元 / 1900 字节）：

| 工具 | 码元 | 字节 | 判定 |
| :--- | ---: | ---: | :--- |
| smart_read_outline | 1221 | 1230 | 通过（本轮未改工具级描述） |
| smart_read_section | 1287 | 1296 | 通过 |
| smart_read_search | 1368 | 1376 | 通过 |

参数级（闸：1900 字节，共 16 个）：

| 参数 | 字节 |
| :--- | ---: |
| smart_read_outline.path | 373 |
| smart_read_outline.outline_from_line | 163 |
| smart_read_outline.doc_version | 197 |
| **smart_read_outline.frontmatter_raw（新）** | **480** |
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

最大参数 `smart_read_section.heading` 646 字节；新参数 `frontmatter_raw` 480 字节。全部远低于 1900。以上数字只作本次快照，守卫不断言具体数值，以 `tests/smoke/handshake.test.ts` 的 `expectDescriptionBudgets` 为准。

## 四、实测：重 frontmatter 文档的 payload_bytes（默认 vs true）

测量时间 2026-11-16T11:47:23+08:00（UTC 2026-11-16T03:47:23Z）；工作区 HEAD `8c1453c` + 本 IMPL 改动未提交状态。样本：构造一份 frontmatter 内含 **120 行 sources 清单**（每条三行：`id`/`ref`/`note`，中文 note）加 title/description/version 的对账型文档，正文仅两小节。用 `handleOutline` 同一 Runtime 分别以默认与 `frontmatter_raw: true` 调用，读响应真值 `payload_bytes`：

| 项 | 值 |
| :--- | ---: |
| 文档大小（`body.length`，UTF-16 码元） | 9295 |
| 默认（不传）`payload_bytes` | 946 |
| `frontmatter_raw: true` 的 `payload_bytes` | 6276 |
| 差值（true − 默认） | 5330 |
| 比值（true / 默认） | 6.634× |
| 默认 `raw_present` / `raw_omitted_chars` | false / 9259（= 原文全长） |
| true `raw_present` / `raw` 长度 / `raw_omitted_chars` | true / 3984 / 5275（3984 + 5275 = 9259，超 4000 上限被切） |

结论：默认响应的 payload 只有 true 的约 15%，浏览型任务省下绝大部分固定成本；本样本原文超 4000 上限，true 态按行边界截断（`raw` 3984 + 欠 5275 = 9259 全长）。补取 hint 分两态（见 §七 `0939ceb` 改判）：默认态附可照抄的 `frontmatter_raw=true` hint，true 超限态改给按行号读文头零散行的指引。「未超限 omitted=0」由 `tests/integration/m2-actions.test.ts` 的 `title-fidelity.md` 小样本覆盖（raw 逐字返回、`raw_omitted_chars=0`）。

## 五、测试与验证

- 默认态：`payload.frontmatter` 无 `raw`、`fields` 照常、`raw_omitted_chars` = 原文全长；hint 含 `frontmatter_raw=true` 调用（m2-actions）。
- true 态：`raw` 逐字返回、未超限 `raw_omitted_chars=0` 且无补取 hint；超 4000 字符按行边界截断、`raw.length + raw_omitted_chars === 原文全长`，且此时 hint 不含 `frontmatter_raw=true` 而是按行号读文头零散行的指引（m2-actions，构造 300 条键值样本；hint 两态见 §七 `0939ceb`）。
- 无 frontmatter：两种参数下 `payload.frontmatter` 均缺席（m2-actions，`big-doc.md`）。
- 参数计数与描述闸：`tests/smoke/handshake.test.ts` 参数计数 16、16 处非空/无 CJK/契约、工具级双闸与参数级字节闸全绿。
- CLI：`tests/unit/cliArgs.test.ts` 解析映射 + `tests/integration/cli-actions.test.ts` 与 MCP 对照一致。
- 门禁：`npm test`、`npm run check`、`npm run check:perf`、`npm run check:full`（结果见交付报告）。

验证入口：`npm test -- outline`、`npm test -- handshake`、`npm test -- cli`、`npm run check`、`npm run check:perf`、`npm run check:full`。

## 六、未验 / 边界

- 未做浏览器/真实 Agent 端到端盲测（本仓无该执行面）；行为由单测与集成测试覆盖。
- `frontmatter_raw=true` 且原文超 4000 字符时，`raw` 只给前段、`raw_omitted_chars>0`；此时再传 `frontmatter_raw=true` 是空操作，故 hint 不再提示它，而是给按行号读文头零散行的指引（`smart_read_section(section_line=1, …)`）。**（2026-11-16 `0939ceb` 改判，原记「未为该场景单设分支措辞、记档不改」作废）**
- CLI 的 `--frontmatter-raw` 不改变 stdout（原文不进终端），故其可观测性仅限「被接受且不改变目录文本」；旗标是否真透传由 parseArgs 单测与 `runOutline` 映射代码共同保证。

## 七、独立对抗审查收口

按四棒流程，本 IMPL 由第一棒实现代理产出，经独立对抗审查**放行：无 P0、无 P1**。两条 P2 均在主仓 `0939ceb` 修复后重新复核通过。

两条 P2 处置（均已在 `0939ceb` 修复）：

1. **两态补取 hint**：此前 `raw_omitted_chars > 0` 不分现场态，一律 push `frontmatter_raw=true` 的补取调用。问题在于「已传 `frontmatter_raw=true` 但原文超 4000 上限被截断」这一态：再传 true 是空操作，仍会截断，hint 却仍提示它，属误导。现按是否已交付 `raw` 分两态——未交付（默认 false）仍提示 `frontmatter_raw=true` 取全文；已交付但仍超限则改走 `frontmatterTruncatedHint`，说明超 4000 上限按行边界截断、指引改用 `smart_read_section(section_line=1, …)` 按行号读文头零散行拿其余部分。对应集成断言由「超限仍含 `frontmatter_raw=true`」改为「超限不含该调用 + 含按行号读取指引」，默认态另补一条含 `frontmatter_raw=true` 的断言。
2. **旧口径回写**：`0939ceb` 同批回写两份早前文档（M2.5 token 经济 DESIGN 与其对应 IMPL）中与新口径不一致的表述，消除两处旧说法。

审查独立复跑（2026-11-16，主仓 HEAD `0939ceb`，干净工作区）：

- 定向测试：203 通过。
- 全量测试：860 通过。
- `npm run check:fast`：8/8 全绿。
- 参数计数 16；`frontmatter_raw` 参数描述实测 480 字节（远在 1900 字节闸内）。
- 重 frontmatter 文档（审查独立样本，与 §四 的 120 行样本不同，故数值不同）：默认 `payload_bytes` 875，`frontmatter_raw: true` 时 6087（默认约为 true 的 14%）。
- 算术自洽：`raw.length + raw_omitted_chars === 原文全长`。
- 截断边界 3999 / 4000 / 4001 字符处置均正确。
- CLI 与 MCP 的 `structure.outline` stdout 逐字节一致。

以上测试数为本次复跑快照（带日期与 HEAD）；易腐，后续以现跑为准。
