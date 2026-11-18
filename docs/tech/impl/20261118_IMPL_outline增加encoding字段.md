# IMPL：outline 的 file_meta 增加 encoding 字段

> 日期：2026-11-18 · 对应 DESIGN：[20261118_DESIGN_outline增加encoding字段](../../design/20261118_DESIGN_outline增加encoding字段.md)（主仓 `733e722`，用户 2026-11-18 批准）
> 范围：只给 `smart_read_outline` 的 `payload.file_meta` 增加恒定字段 `encoding`（UTF-8 文件也为 `utf-8`）。取值小写规范化，复用到解码器已回带的编码，不新增解码逻辑、不改解码行为。section/search 的 payload 键集不变、不含该字段；不加参数；不改 `cost_tier`/`cost_drivers`；不改 `encodingNotice` 内容。

## 一、落地清单

| 文件 | 改动 |
| :--- | :--- |
| `src/pipeline/textDecoder.ts` | 无改动。`decodeBytes` 早已回带 `encoding`（BOM 命中回 `UTF-8`/`UTF-16LE`/`UTF-16BE`；严格 UTF-8 回 `UTF-8`；探测命中回白名单直印名如 `Big5`/`Shift_JIS`；回退回 `GB18030`），本次只消费它 |
| `src/types.ts` | `ParsedDoc` 增加 `encoding: string`（含语义注释：解码实际采用的编码、小写规范化、只进 outline 的 file_meta） |
| `src/router.ts` | `decodeLoadedBytes` 返回类型加 `encoding: string`，透传 `decoded.encoding`；`buildParsedDoc` 加 `encoding: string` 形参并写入 `doc.encoding = encoding.toLowerCase()`；`loadDocument` 调用处传入 `decoded.encoding`；`outlineEnvelope` 的 `file_meta` 增加 `encoding: p.encoding` |
| `tests/integration/encoding-detection.test.ts` | 加 `fileMetaEncoding` 助手；在 GBK / Big5 默认 / 假探针 Big5 / 假探针 Shift-JIS / UTF-16LE / UTF-16BE / UTF-8 / chardet 回退各用例断言 `file_meta.encoding`；新增一例断言 outline 恒有 `file_meta.encoding`、section/search 顶层 payload 无 `encoding` 与 `file_meta` |
| `tests/unit/parseCache.test.ts` | 假 `ParsedDoc` 字面量补 `encoding: "utf-8"`（类型新增必填字段后编译需要） |
| `README.md` / `README.zh-CN.md` | `file_meta` 示例加 `encoding`；要点里 `file_meta` 说明补「解码实际采用的编码、恒定出现、小写、UTF-8 为 utf-8」；编码章节末句改为点明 outline 额外暴露 `file_meta.encoding`、section/search 不加该字段 |
| `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` | §3.3 响应示例 `file_meta` 加 `encoding`；§3.3 要点补一条 `file_meta.encoding` 说明；头部版本 v1.57→v1.58 |
| `docs/prd/20260914_PRD_修订历史.md` | 新增 v1.58（2026-11-18）条目 |

`AGENTS.md` 未硬编码 `file_meta` 字段清单、也未涉及编码字段，无需改动。

## 二、关键实现裁定

### 2.1 取值来源就是解码实际采用的编码，单一来源不重推断

`decodeBytes` 的内部各分支已经各自知道「本次用了哪个编码」：BOM 分支回 `bom.encoding`，严格 UTF-8 回 `"UTF-8"`，探测命中回白名单直印名，回退回 `"GB18030"`。本字段直接取这条返回值，**不在 router 侧另做编码推断**，避免出现「解码用一个、上报另一个」的双真源。DESIGN §二-3「不新增解码逻辑」由此闭合。

### 2.2 小写规范化放在 `ParsedDoc` 构造处（缓存内即小写）

`buildParsedDoc` 里写 `encoding: encoding.toLowerCase()`，即进入解析缓存的值已是小写，`file_meta` 直接取 `p.encoding`。这样缓存命中与重建两条路径输出一致，且下次有人复用 `ParsedDoc.encoding`（非 outline 场景）拿到的也是同一规范形。解码 label 与产出值对应关系：`UTF-8`→`utf-8`、`UTF-16LE`→`utf-16le`、`UTF-16BE`→`utf-16be`、`GB18030`→`gb18030`、`Big5`→`big5`、`Shift_JIS`→`shift_jis`、`EUC-JP`→`euc-jp`、`EUC-KR`→`euc-kr`、`windows-1252`→`windows-1252`、`ISO-8859-1`→`iso-8859-1`、`GBK`→`gbk`。

### 2.3 只进 outline 的 file_meta，section/search 不动

`file_meta` 只在 `outlineEnvelope` 出现（全仓仅此一处构造 `file_meta`）。section/search 的加载器读到同一个 `ParsedDoc`（带 `encoding`），但它们的 payload 不含 `file_meta`，也没有把 `p.encoding` 写到任何字段，故 section/search 键集零变化（已由新增用例钉住：顶层 payload 无 `encoding`、无 `file_meta`）。

### 2.4 encodingNotice 原样保留，与 encoding 并存

`encodingNotice` 的产生、内容、随三条响应回带的逻辑一字未动。字段分工：`encoding` 是稳定的机器可读事实（用了什么编码），`encodingNotice` 是给人看的过程解释（为什么用它、检测器认为是什么、要不要装 chardet），二者并存不矛盾（GBK 默认下 `encoding="gb18030"` 与 notice 的「decoded as GB18030」一致）。

### 2.5 字段体积与预算闸

单字段 JSON 形如 `"encoding":"utf-8",`，实测 19 / 21 / 22 UTF-8 字节（utf-8 / gb18030 / utf-16le，见 §三）。相对 40 KB 整响应闸可忽略，`payload_bytes` 相应小增，不影响预算判定。

## 三、实测（各编码一次过 MCP 全链路）

测量时间 2026-11-18，工作区 HEAD `733e722` + 本次改动未提交状态；用真实 `InMemoryTransport` + `createSmartReadServer` 调 `smart_read_outline`，读 `payload.file_meta.encoding` 与 `payload_bytes`。

| 样本 | `file_meta.encoding` | `payload_bytes` | 该字段占字节（含逗号） |
| :--- | :--- | :--- | :--- |
| UTF-8（`# Hello\n\nWorld\n`） | `"utf-8"` | 676 | 19 |
| GBK 字节（默认 off，按 GB18030 解） | `"gb18030"` | 695 | 21 |
| UTF-16LE（带 BOM） | `"utf-16le"` | 687 | 22 |

其余取值由定向测试断言（同一套构造：`tests/integration/encoding-detection.test.ts`）：

- UTF-16BE（带 BOM）→ `utf-16be`
- 假探针 Big5（`encodingDetector=auto`，confidence 0.99）→ `big5`
- 假探针 Shift_JIS（confidence 0.85）→ `shift_jis`
- UTF-8 有/无 BOM → `utf-8`；非 UTF-8 时 `encodingNotice` 仍在且与 `encoding` 不矛盾

## 四、验收对照（DESIGN §五）

1. UTF-8 文档 outline `file_meta.encoding === "utf-8"` —— 通过（实测 + 用例）。
2. GBK → `gb18030`；UTF-16LE/BE → `utf-16le`/`utf-16be`；假探针 Big5 → `big5` —— 通过。
3. 非 UTF-8 时 `encodingNotice` 仍在且与 `encoding` 不矛盾 —— 通过（GBK 用例同时断 notice 「decoded as GB18030」与 field `gb18030`）。
4. section/search payload 键集不变（无 encoding 字段）—— 通过（新增用例断言顶层 payload 无 `encoding`/`file_meta`）。
5. `npm run check` / `check:perf` / `check:full` 全绿 —— 见 §五。
6. README/PRD 同步 —— 已改双档 README 与 PRD §3.3 示例/要点及修订历史。

## 五、验证结果

- 定向测试：`encoding-detection`（14）、`handshake`（25）、`m2-actions`（51）、`outline-include-hints`（7）、`degraded-outline-paging`（1）、`payload-bytes`（4）、`cli-actions`（50）共 152 用例全绿。
- `npm run typecheck` 通过。
- `npm run check` / `npm run check:perf` / `npm run check:full` 结果见提交前后记录（本文写于实现阶段；以 `git log` 与本地 check 输出为准，不在此抄易腐值）。

## 六、未验项 / 边界

- 真实 `chardet` 探测到的 `GBK` 会得到 `gbk`（白名单直印名 `GBK` 小写），非 `gb18030`；默认 `off` 下 GBK 文件走 GB18030 回退才得 `gb18030`。这是「解码实际采用的编码」语义的应有结果，不是缺陷。
- 二进制 / PDF / ZIP 等被魔数嗅探拒读的文件不产生 `ParsedDoc`，无 `encoding`（失败响应不带 `file_meta`）。
- 本字段不参与 `payload_bytes` 之外的任何预算口径与 `reading_guide` 计算。

## 七、审查收口

> 收口日期：2026-11-18

- **跨模型审查**：由 GLM 独立执行（独立于实现模型 DeepSeek），结论**放行**，**无 P0/P1**。
- **P2（唯一一条）**：设计稿头部需补交付状态行（原写「设计待用户确认」）。处置：本次收口已在 DESIGN 头部加交付状态行（已完结、定稿日期 2026-11-18），并把「设计待用户确认」改为已实现、审查收口。
- **审查独立复跑**：GLM 自行复跑定向测试 `tests/integration/encoding-detection.test.ts` 与 `npm run check:fast`，结果与本记录一致（全绿）；并复核实测映射 UTF-8→utf-8、GBK→gb18030、UTF-16LE/BE→utf-16le/utf-16be、假探针 Big5→big5，section/search 键集不变，非 UTF-8 时 encodingNotice 保留且与 encoding 不矛盾，二进制拒读无 file_meta。
