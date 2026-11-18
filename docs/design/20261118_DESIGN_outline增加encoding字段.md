# DESIGN：outline 的 file_meta 增加 encoding 字段

> 日期：2026-11-18 · 状态：**已完结，定稿日期 2026-11-18**——已实现并审查收口；查证 `git log 733e722..b76e2a2`、定向测试 `tests/integration/encoding-detection.test.ts`、`npm run check:fast`。
> 范围：只给 outline 的 `payload.file_meta` 增加一个稳定字段 `encoding`。不加 cost_tier / cost_drivers。

## 一、背景与取舍

外部讨论提议给响应加三个成本/编码信号字段。实测核查（2026-11-18）：

- `cost_tier`（small/medium/large）：**冗余**。现有 `reading_guide` 已给出更强、可执行的成本判断，例如小文档「Too small to page through: prefer the built-in file reader…reading more than about 1 section costs more than whole」、大文档「Targeted reading only…reading more than about 22 sections of this file costs more than reading it whole」。比一个档位标签有用。
- `cost_drivers`：**大半冗余**。大小在 `file_meta.size_bytes`，每节规模在目录行尾注。
- `encoding`：有一点增量——现在非 UTF-8 只在 `notices` 里弹一句说明，没有一个稳定的机器可读字段。

用户 2026-11-18 拍板：**只加 `encoding`，cost_tier / cost_drivers 不做。**

## 二、契约

1. `smart_read_outline` 的 `payload.file_meta` 增加 `encoding: string`，**恒定出现**（UTF-8 文件也有，值为 `utf-8`）。
2. 取值小写规范化：`utf-8`、`utf-16le`、`utf-16be`、`gb18030`、`big5`、`shift_jis`、`euc-jp`、`euc-kr`、`windows-1252`、`iso-8859-1` 等——即解码实际采用的编码，统一小写。
3. 来源：解码器（`decodeBytes`）已返回 `encoding`，本次把它从 `decodeLoadedBytes` 透传到 `ParsedDoc`，再放进 outline 的 `file_meta`。不新增解码逻辑。
4. 现有非 UTF-8 的 `encodingNotice`（说明用了什么编码、检测器认为是什么）**保留**：`encoding` 字段是稳定的机器可读事实，notice 是给人看的过程解释。
5. 只作用于 outline。section/search 本轮不新增该字段（它们非 UTF-8 时仍有 encodingNotice）。
6. 字段体积极小（一二十字节），不影响预算闸。

## 三、不做

- 不加 `cost_tier`、`cost_drivers`（见 §一，已由 reading_guide / size_bytes / 尾注覆盖）。
- 不加任何参数、不改解码行为、不改 section/search payload。
- 不改 encodingNotice 内容。

## 四、落点

- `src/pipeline/textDecoder.ts`：`decodeLoadedBytes`（router 侧）保留 `decoded.encoding`。
- `src/types.ts`：`ParsedDoc` 增加 `encoding: string`（或复用现字段）。
- `src/router.ts`：`file_meta` 增加 `encoding`，值小写规范化（`toLowerCase()` 需保证与解码 label 对应）。
- 测试：UTF-8→utf-8、GBK→gb18030、UTF-16LE→utf-16le、探测 Big5（假探针）→big5；字段恒在。

## 五、验收

1. UTF-8 文档 outline：`file_meta.encoding === "utf-8"`。
2. GBK 文档：`"gb18030"`；UTF-16LE/BE：`"utf-16le"/"utf-16be"`；假探针 Big5：`"big5"`。
3. 非 UTF-8 时 encodingNotice 仍在，且与 encoding 字段一致（不矛盾）。
4. section/search payload 不变。
5. `npm run check`、`check:perf`、`check:full` 全绿；跨模型独立审查后收口。
6. README/PRD 若描述 file_meta 则同步加 encoding。

## 六、落地

实现记录见 [IMPL outline 增加 encoding 字段](../tech/impl/20261118_IMPL_outline增加encoding字段.md)。
