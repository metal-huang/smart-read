# IMPL：outline 的 file_meta 增加 char_count 与 line_count

> 日期：2026-11-21 · 类型：IMPL（实现落地记录）· 方案：[DESIGN outline 的 char_count 与 line_count](../../design/20261121_DESIGN_outline_char_count与line_count.md)
> 落地提交：`feat(outline): file_meta增加char_count与line_count`（见 git log）

## 一、落地范围

按 DESIGN 全量落地：outline 的 `payload.file_meta` 新增 `char_count`（Unicode 码点数）与 `line_count`（总行数），并澄清 `size_bytes` 语义为磁盘原始字节（I/O 参考）。section/search payload 不动，MCP 参数不动（故 CLI 参数集不变、cli-mcp-parity 漂移守卫不受影响）。

## 二、实现裁定与口径

1. **`char_count` 在解析期算一次、随 `ParsedDoc` 缓存**：`parseStructure` 新增 `ParseResult.charCount`，用 `for...of` 遍历 `source` 数码点（每次迭代产出一个完整码点，代理对按一个记），与 `totalBytes` 同处理、随缓存，故 outline 每次重扫只读字段不重算。字段进 `ParsedDoc.charCount`。
2. **`line_count` 取行偏移表长度 `lineStarts.length`**（DESIGN §二给出的首选来源）。它与行号坐标严格一致：`buildLineStarts` 每个 `\n` 起一个新行首，`sliceLines`/查无错误文案里的「N lines total」用的也是 `lineStarts.length`，故「最大合法行号 = line_count」是对同一份行表的平凡事实，不另造第二把尺。**边界说明**：空文件 `buildLineStarts("")` 返回 `[0]`（长度 1），与既有查无文案「1 lines total」一致；`ParseResult.lineCount` 在空文件上是 0（历史口径），本字段特意不用它，以保证坐标一致。
3. **`size_bytes` 取值不变**：仍是 `stat` 的磁盘原始字节。仅在其字段注释与文档里澄清语义为「磁盘字节（I/O 参考）」，与 `char_count`（不随编码变、衡量内容量）分工——一个随编码变衡量 I/O，一个不随编码变衡量内容量。
4. **只作用于 outline 的 `file_meta`**：section/search 不新增 `char_count`/`line_count`，其 payload 键集不变。

## 三、改动文件清单

- `src/types.ts`：`ParsedDoc` 增加 `charCount`、`lineCount`；`sizeBytes` 注释澄清为磁盘字节（I/O 参考），并写明与 `charCount` 的分工。
- `src/pipeline/structureParser.ts`：`ParseResult` 增加 `charCount`；新增内部函数 `countCodePoints`（`for...of` 数码点）；`parseStructure` 返回时计算。
- `src/router.ts`：`buildParsedDoc` 填入 `charCount: parse.charCount`、`lineCount: lineStarts.length`；outline 的 `file_meta` 输出 `char_count`、`line_count`，并补 `size_bytes` 语义注释。
- `tests/integration/outline-file-meta-counts.test.ts`：新增 6 条验收测试（UTF-8 码点数、编码无关性、emoji 码点、line_count 对账、体积闸与字段覆盖面）。
- `tests/unit/parseCache.test.ts`：`fakeParsed` 补两个新必填字段。
- `README.md` / `README.zh-CN.md`：双档 `file_meta` 说明（示例 JSON 与 §3 契约要点）加 `char_count`/`line_count`、澄清 `size_bytes` 语义。
- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md`：§3.3 示例与要点同步，版本升 v1.59。
- `docs/prd/20260914_PRD_修订历史.md`：新增 v1.59 修订条目。

## 四、实测证据（2026-11-21，工作区含本次改动，HEAD 6c62af6 之上）

用真实 `handleOutline` 对临时 fixture 取 `file_meta`，并用计算核对（node 逐码点/逐字节复算一致）：

### 4.1 编码无关性对照：UTF-8 存 vs UTF-16LE（带 BOM）存

Node 无内置 GBK 编码器，故采用任务书允许的替代对照法：**同一内容分别以 UTF-8 与 UTF-16LE（带 BOM）存盘**。对照样本（汉字为主，UTF-8 3 字节/字，UTF-16LE 2 字节/字 + BOM）：

| 存法 | encoding | char_count | size_bytes |
|---|---|---|---|
| UTF-8 | `utf-8` | 107 | 311 |
| UTF-16LE + BOM | `utf-16le` | 107 | 216 |

结论：**`char_count` 相等（107 = 107）、`size_bytes` 不等（311 ≠ 216，差 95 字节）**——码点数与编码无关，字节数与编码相关，符合 DESIGN §五 验收 2。

### 4.2 含 emoji 文档：按码点计

样本 `# Emoji 标题\n\n火箭🚀与笑脸😀混排正文。\n`（含 2 个 emoji）：

- `char_count` = 25（`Array.from` 码点数，emoji 各记 1）
- 该串 UTF-16 码元数 = 27（2 个代理对各多占 1 个码元）
- 断言 `char_count === source.length - 2` 成立 ⇒ emoji 记 1，不因代理对记 2。

### 4.3 line_count 对账

样本（末行为标题、无尾换行）：`# 文档标题\n概述一行\n## 第一节\n内容甲\n## 第二节`

- `line_count` = 5（= `split("\n").length` = `lineStarts.length`）
- 用 `section_line = 5` 定位末节成功（最大合法行号 = line_count）
- `section_line = 6` 越界，错误文案含 `5 lines total`，与 `line_count` 同值。

### 4.4 体积闸

新增两个数字字段对默认响应体积是常数级小增（合计约数十字节）。`outline-file-meta-counts.test.ts` 断言 `payload_bytes === Buffer.byteLength(JSON.stringify(payload))` 且远小于 40KB 主闸；既有 40KB 双闸用例（`dual-gate-budget`、`degraded-outline-paging`、`m2-actions` 逼闸实证）全绿。

## 五、门禁结果

- `npm run check`：全部 11 项通过（含类型检查、lint 计数对基线、全量测试、性能守卫确定性检查项）。
- `npm run check:perf`：22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽全部通过。
- `npm run check:full`：全部 13 项通过（含构建、knip、完整性能守卫）。

## 六、未验 / 边界

- 未做真实 GBK 存盘对照（Node 无内置 GBK 编码器，且 chardet 为可选依赖）；编码无关性由 UTF-8 vs UTF-16LE 对照实证。两者共享同一「解码后 `source` 数码点」路径，GBK 存盘走同一条解码后路径，结论等价。
- `line_count` 在空文件上取值 1（与行偏移表及查无文案「1 lines total」一致），非 0；此为坐标一致性口径，非缺陷。

## 七、审查收口（2026-11-21）

跨模型独立审查（GLM）放行，无 P0/P1；1 条 P2 文档措辞，已修。

- **P2-1（措辞，已修）**：`char_count` 实际计的是**整个解码文档的 Unicode 码点数（含 frontmatter 与换行符/CR）**，实现正确（frontmatter-only 文件 `char_count=17` = 全文码点数）。原 DESIGN §二 / README 双档 / PRD 写成「解码正文 / decoded body」，可能被误读为不含 frontmatter；已统一改为「整个解码文档的 Unicode 码点数（含 frontmatter 与换行符/CR）」，`line_count` 同理改为「整个文档的总行数」。只改文档措辞，不改实现、不改数值。
- **真实 GBK 实测**：审查以真实 GBK 存盘对照，同一内容 `char_count` 45 = 45，编码无关（`size_bytes` 随编码变）。此项补上本 IMPL §六「未做真实 GBK 存盘」的对照缺口，结论与此前 UTF-8 vs UTF-16LE 对照一致。
- **emoji 按码点**：emoji 记 1，不因 UTF-16 代理对记 2，与 §4.2 一致。
- **line_count 边界**：空文件 `line_count = 1`，与越界错误文案「1 lines total」一致；最大合法行号 = `line_count`，边界正确。
- **键集无泄漏**：section / search 的 payload 键集不变，不含 `char_count` / `line_count`。
- **随解析缓存未重算**：`char_count` 在解析期随 `ParsedDoc` 缓存，outline 每次重扫只读字段、不重算。
