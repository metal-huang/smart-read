# SmartRead 参考手册

[English](reference.md) · 中文 · [返回 README](./README.zh-CN.md)

本文档收录 SmartRead（`smart-read`）的完整接口契约、响应结构、CLI/MCP 行为对照、预算与限制、编码与配置开关，以及源码仓设计文档索引。快速安装与上手请看 [README.zh-CN.md](./README.zh-CN.md)。

---

## 一、核心机制与双端定位

SmartRead 采用读取时按文档结构切分（反向 RAG）：不在写入时切块入库，没有向量库、没有网络调用、没有落盘缓存（解析缓存仅存进程内存）。分发产物将两个入口各自打成单文件 bundle（`dist/cli.js` 与 `dist/index.js`），零运行时依赖。

每次响应只交付当前需要的目录窗口、章节片段或命中清单；**内容预算按 UTF-8 字节与 Unicode 码点双闸（先撞先停）**，整响应预算为单字节 40 KB，规模与截断都用真实游标表达，不靠 token 估算。

```text
smart_read_outline ──目录（一行一节）──▶ 选中一行
        ▲                                    │
        │                      把那一行照抄回来：标题 + 尾注 {起-止}
   续读游标（也是行号）                          ▼
                                   smart_read_section ──▶ 只有那一节的正文
```

> **下钻规则**：调用 `smart_read_section` 需提供 `heading`（那一行的标题文本）或 `section_line`（同一行尾注 `{起-止}` 的起始行），**两者至少给一个**；同时必须带上上一响应回带的 `doc_version` 版本戳用于并发校验。没有戳时，section 只接受完整字符串 `"unverified"`：读当前磁盘文件并回带真实戳；缺字段仍拒绝。结束行照常印在尾注与面包屑里供导航，但不是入参。同一戳内坐标对不上时不拒读，而在 `notices` 里报告当前范围；**真实戳与当前版本不符时本次调用直接失败**，需重取目录拿新戳。

### 1.1 适用时机与读取分工

**≥ 200 行或 ≥ 8 KB（或规模未知）的 Markdown 默认 outline 优先**：先取目录再按需下钻，已有明确查找目标时直接 search。以下三类场景直接使用内置读文件工具更合适：

- 已明确知道文件同时满足 `< 200 行且 < 8 KB` 的短文档（一轮直读比目录+下钻更省）；
- 非 Markdown 文件；
- 任务本身必须逐字拿到全文（全文翻译、逐行校对、逐字审计）。

Server instructions 与工具描述表达默认偏好，不覆盖用户的明确指令。

**按任务选择由谁来读**：

- **一次性消化大文档**：派独立子会话或子代理做渐进式阅读。任务书里显名 `smart_read_outline`、`smart_read_section`、`smart_read_search`，并要求最终报告附原文引用与真实行号；主会话只收最终报告，不接收中间阅读输出。
- **交互式讨论**：主会话直接用这三个工具渐进读，让每轮追问决定下一步取目录、下钻还是搜索。

<a id="dual-interface"></a>
### 1.2 终端 CLI 与 MCP 对照

同一个 `smart-read` 命令既给终端人/脚本/管道用，也通过 `smart-read serve` 给 Agent 提供 stdio MCP 服务。两边走同一套解析与渲染代码，同一文件的同一节正文文本与 MCP payload 一致（CLI 末尾无换行时会补一个 `\n`）。

| CLI | MCP 工具 |
| :--- | :--- |
| 无动作参数 | `smart_read_outline` |
| 位置参数标题，或 `--line` | `smart_read_section` |
| `--search` | `smart_read_search` |

参数名沿用 MCP 入参：`--depth`、`--content-offset`、`--start-from-line`（section）；`--context`、`--limit`、`--rank bm25|structure`、`--case-sensitive`（search）；`--outline-from-line`、`--doc-version`（outline；仅影响 MCP 信封字段的 `frontmatter_raw` 与 `include_hints` 不设 CLI 参数，因为 CLI stdout 始终只打印正文文本）。

- **纯文本输出**：CLI 剥掉 JSON 外壳，打印 MCP payload 里的正文文本——目录行保留 `{起-止 子节数 规模}` 尾注与 `[tags]`，section 输出该节正文原文，search 输出原样命中清单。stdout 不出现 `structure_level`、`doc_version`、`payload_bytes`、hint 或 notice，没有 `--json` 模式；需要结构化字段请用 MCP。
- **退出码**：`0` 成功（含无标题文档的正常降级），`1` 业务查无（章节找不到、搜索无命中、行号落在所有节之外），`2` 用法或环境错误（参数不合法、文件不存在或不可读）。诊断只走 stderr，stdout 可直接接入 `head`、`grep`、`sed`、`wc`。
- **只读不改文档**：输出走 stdout，诊断走 stderr；保存结果由调用方用 shell 重定向（`smart-read docs/a.md "Setup" > out.md`）。CLI 不提供 `-o` 写文件选项，避免覆盖正在读取的文档（§4.3 可选本地遥测默认关闭，仅在显式开启时写元数据日志）。

---

## 二、调用与响应示例

以下按当前响应契约整理节选示例；`doc_version`、`payload_bytes`、行号与命中数随文档变化，不能照抄动态值。

<a id="outline-format"></a>
### 2.1 取目录（Outline）

调用：`smart_read_outline({ path: "docs/prd/....md" })`

```jsonc
{
  "doc_version": "0cf1b7351f09",           // 版本戳，响应回带；下钻时必带（照抄回传即是并发校验）
  "structure_level": "full",               // 结构提取程度：full=章节树可用 / paragraphs=无标题结构按段落分组 / none=没有任何结构
  "payload_bytes": 1820,                   // 只量 JSON.stringify(payload) 的 UTF-8 字节，不是整份响应，也不是文件大小
  "payload": {
    "file_meta": { "path": "D:/repo/docs/prd.md", "format": "markdown", "encoding": "utf-8", "size_bytes": 62345, "char_count": 20345, "line_count": 410 },
    "frontmatter": {
      "fields": { "title": "PRD：SmartRead MCP", "draft": "false" },
      "raw_omitted_chars": 412             // 默认不返回原文；此值等于文档头原文全长。传 frontmatter_raw=true 才回带 raw（仍受 4000 字符上限截断）
    },
    "structure": {
      "total_sections": 30, "max_depth": 3,
      "truncated": false, "next_outline_from_line": null, "remaining_entries": 0,
      "presentation": { "form": "tree", "folded_below_level": null, "encoding": "markdown" },
      "outline": "# PRD：SmartRead MCP —— 面向 Agent 的结构感知渐进式文档阅读工具 {1-410 8 28200} [裁定, v1, 标题, 大纲, 行号]\n## 第一部分：背景与动机 {9-81 5 3200} [部分, 动机, 背景]\n### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]"
    }
    // structure_quality 默认不返回（实验性特性）。开启方法见下方配置文件一节。
  },
  // next_actions_hint：默认只含功能型 hint（截断续读游标、frontmatter 补取、折叠展开），
  // 传 include_hints=true 才追加固定教学样例。
  "notices": ["Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes"]
}
```

**目录行格式**（一行一节）：

```text
### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]
└── 标题原文，逐字等于源文件那一行 ──┘└起-止 ┘ │ │    └ 该节子树规模（UTF-8 字节数直印）
                                            │ └ 子节数：0 = 叶子；>0 = 还有更深的没展开
                                            └ 起始行 = 下钻入口（这一行的标题文本同样是入口）
尾注后的 [..] = 该节的补充线索词 tags：top 5（按综合得分 tf × 温和 IDF × 短强调加权排序，并相对首名做动态截断）、每个 ≤20 码位，只含正文里超出标题的词
（某节 tags 为空说明该节内容基本被标题覆盖，不印）
```

- **同名节显示序号**：同一父节下同一标题文本出现 ≥ 2 次时，从第 2 个起在标题后印 ` (n)`，第 1 个不加。例如日志类文档里 30 个同名节会印成 `## Tool: read`、`## Tool: read (2)`、…、`## Tool: read (30)`，抄任意一行回来都能唯一定位。序号只作显示：内部 `section_id`（已不出网）、`title` 元数据、匹配用的原文标题都不变；抄整行（带尾注与 tags）回来时会与尾注一并剥掉再匹配。只抄 `## Tool: read`（不带序号）仍会回候选，服务端不猜。
- **代码块词过滤**：每个候选词统计「落在代码块（围栏 / 缩进）与行内代码里的出现次数 ÷ 本节出现次数」，占比 ≥ 0.8 视为代码词（默认剔除）。不依赖词表——JSON 键名 `path`/`type`/`description`、Python 的 `args`/`kwargs` 或 SQL 关键字都会自动消失，只出现在正文里的词不受影响。
- **标题不美化**：闭合井号 `## 标题 ##`、多余空格、行内标记原样保留，setext 标题无井号。唯一例外是超长标题：超过 2000 码位只留前 2000 并加 `...(over 2000 code points; truncated)`，发生截断时 `notices` 说明，截断后的标题仍能抄回 `heading`。
- 层级按井号判定，不按深度补写；`{}` 从行尾往前剥，标题本身含 `{5-24 4 2629}` 也能完整还原。

<a id="section-drilldown"></a>
### 2.2 读章节正文（Section）

调用：`smart_read_section({ path: "docs/prd/....md", section_line: 11, doc_version: "<第 1 步回带的戳>" })`（或传 `heading: "### 1.1 要解决的问题"`）。标题与行号至少给一个，两个都给时以标题定位、行号当核对。

返回 `content`（含标题行原文）、`line_range`、`section_path`、`breadcrumb`、受多闸约束的 `children` 前缀与字节统计。正文超过单节内容预算（默认 **6000 Unicode 码点或 18000 UTF-8 字节，先撞先停**）时优先切在最近段落边界（无段间隔时按码点硬切）并给 `next_content_offset`，回传即续读；子节导航清单被截短时由 `children_outline_from_line` 转 outline 恢复。当**无真子节、非降级段落组**的正文被截断且存在 ≥ 40 UTF-8 字节候选段落时，payload 额外附带 `paragraph_map` 段落线索菜单（见 §3.3），每段一条 `{start_line, size_bytes, clue}`，可用 `start_from_line` 直接跳段。每个 `clue` 省略号前的片段（≤ 20 码位）从该段原文逐字摘出，超长时追加 `…（省 N 字）` 后缀，仅供定位（非摘要），判断段意以正文为准。

**版本戳与坐标校验规则**：

- `doc_version` 与当前版本一致：若 `section_line` 抄错或与标题指向的当前起始行不一致，仍按标题定位照读，并在 `notices` 报当前范围。
- `doc_version` 与当前版本不符：本次调用直接业务失败，不重读旧坐标；按 hint 重取目录获得新戳后再试。`"Unverified"`、首尾空白和 `"latest"` 均为普通不符，不是哨兵。
- `doc_version` 恰好是 `"unverified"`：section 跳过比对并读当前磁盘文件。响应回带真实 12 位戳（不回带哨兵），并在 `notices` 说明调用方声明未比对。下次原样回传该真实戳。outline 续读仍需上一窗真实戳，search 多传 `doc_version` 仍拒绝。

同戳内的坐标提示示例：

```text
The supplied coordinate (line 4) does not match this section's current coordinates (the file version is unchanged because doc_version matches the current version): "1.1 要解决的问题" now spans lines 7-9; content was read anyway
```

同名节有多处且无法靠行号唯一消歧时不猜，回候选清单供补行号。

<a id="search-syntax"></a>
### 2.3 文档内定位（Search）

调用：`smart_read_search({ path: "docs/prd/....md", query: "反向 RAG", limit: 3 })`

search 负责**定位**而非全文阅读：返回 grep 式命中清单，一行一条 `行号 方式: 原文`，按相关度降序，所属节变化处印锚点（`## 标题 {起-止}`）。无标题章节归属的命中前印区域标签：`[frontmatter]`（frontmatter 块内）或 `[preamble]`（首个标题前、frontmatter 之外）；降级段落组 chunk 不印区域标签。

```jsonc
{
  "structure_level": "full",
  "payload_bytes": 612,
  "payload": {
    "query": "反向 RAG",
    "total_hits": 8, "shown_hits": 3, "truncated": true,
    "results": "### 1.2 产品定位：反向 RAG {23-41}\n23 exact: ### 1.2 产品定位：反向 RAG\n25 exact: RAG 与 SmartRead 是同一问题的两种相反时序——...\n27 exact: - **RAG 在写入时切**：...",
    "context_delivered": { "requested": 0, "lines": 0, "trimmed": false }
  },
  "next_actions_hint": ["smart_read_section(section_line=23, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")", "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"],
  "notices": ["Found 8 hits; limit=3 returned only the first 3. Raise limit (maximum 100) to see more, or narrow the query"]
}
```

检索先跑 BM25 主层（中文按 bigram，索引另补 CJK 单字）；全文档零命中时才用英文编辑距离扩展，兜底层不扩 CJK。`exact` = 该行含全部查询词、`partial` = 只含部分查询词、`fuzzy` = 英文拼写变体兜底命中、`regex` = 正则模式命中，主层与兜底层不混合。命中行号可直接传给 `smart_read_section(..., section_line=23, doc_version=...)`；无章节归属的命中行号同样可下钻，section 原样返回该文头区域（`section_path` 为 `null`，超单跳预算时以 `content_offset` 分页续读）。

### 2.4 无结构降级与显式拒绝

无标题文档仍返回地图（`structure_level: "paragraphs"`，原因写入 `structure_level_reason`）：

```jsonc
{
  "structure_level": "paragraphs",
  "structure_level_reason": "No heading structure detected; content is grouped by paragraphs",
  "payload": { "structure": { "outline": "(Paragraph group 1) {1-9 0 381}\n..." } }
}
```

不支持的文件明确拒绝且不发送内容（`payload: null`，走业务响应包装，协议层不抛异常）：

```jsonc
{
  "structure_level": "none",
  "error": "v1 supports only Markdown (.md / .markdown); received extension .json: D:/repo/data.json. Convert the file to .md, or use the native Read/Grep tools"
}
```

**判定失败只认 `error` 字段是否存在**：`structure_level` 只表达结构提取程度，与成败无关——在结构完好的文档中查无某节时会返回 `structure_level: "full"` + `error`。

---

<a id="tool-contract"></a>
## 三、三工具完整契约

### 3.1 共用规则：路径、版本戳与响应

- `path` 对三个工具均必填。优先用绝对路径；相对路径按客户端 roots 解析：恰好一个根命中就读该文件，多根命中回候选绝对路径，零命中回文件不存在并列 roots。客户端不支持 roots 或根列表为空时退回服务端 cwd，并在 `notices` 声明最终路径。roots 只是便利锚点，白名单仍作用于最终路径。
- `doc_version` 是 CAS 版本戳，不是定位凭据。section 必填；outline 只有带 `outline_from_line` 续读时必填；search 不接收该入参，但响应照常回带供后续 section 使用。戳不符时所有依赖旧戳的调用均业务失败。section 另接受完整字符串 `"unverified"` 跳过比对，响应回带真实 12 位戳并加一条 notice；outline 续读和 search 不接受该哨兵。
- 成功响应不含 `error`；业务失败含 `error`，不向协议层抛异常。仅 zod strict 校验失败、缺按动作必填参数等用法错误走 `-32602`。`structure_level` 在成功与失败响应中都只表达结构提取程度。
- 顶层 `payload_bytes` 只量 `JSON.stringify(payload)` 的 UTF-8 字节数。`file_meta.size_bytes` 是磁盘文件字节（随编码变）；`file_meta.char_count` 是解码文档的 Unicode 码点数（含 frontmatter 与换行符/CR）；`file_meta.line_count` 是总行数（两者不随编码变）。目录行、`children[].size_bytes`，以及 section 的 `content_bytes` / `direct_bytes` / `subtree_bytes` / `remaining_bytes` 均为精确 UTF-8 字节。`next_actions_hint` 给出下一步调用指引（部分条目为含 `<…>` 占位符的模板或说明句）；`notices` 只解释本次实际发生的折叠、截断、降级、路径解析或呈现。

### 3.2 `smart_read_outline`

| 参数 | 规则 |
| :--- | :--- |
| `path` | 必填，目标 `.md` / `.markdown` 文件 |
| `outline_from_line` | 可选续读游标，源文件 1-based 行号；从该处继续给目录 |
| `doc_version` | 带 `outline_from_line` 时必填，原样回传上一窗的戳 |
| `frontmatter_raw` | 可选布尔，默认 `false`。为 false 时 `payload.frontmatter.raw` 不返回、`raw_omitted_chars` 等于原文全长；为 true 时回带逐字原文（仍受 4000 字符上限截断） |
| `include_hints` | 可选布尔，默认 `false`。为 false 时 `next_actions_hint` 不附固定教学样例（`smart_read_section` 下钻样例与 `smart_read_search` 样例）；功能型 hint 无条件保留，无任何 hint 时该字段整体省略。为 true 时追加固定教学样例（非空目录追加 `section` 与 `search` 两条；空目录窗仅追加 1 条 `search` 样例） |

- 目录一行一节：`title {start-end children_count size_bytes}`，可再跟 `[tags]`。
- **同名节显示序号**：同一父节下同一标题文本出现 ≥ 2 次时，第 2 个起在标题后印 ` (n)`，第 1 个不加。抄 `heading="Tool: read (2)"` 唯一定位第 2 个，只抄 `heading="Tool: read"` 仍回候选。
- **代码块词过滤**：候选词在代码块 / 行内代码中的出现占比 ≥ 0.8 按代码词处置（默认剔除，可配成只降权）。
- `presentation.form`：`tree` = 未折叠、未瘦身的完整树；`compact` = 导航成本过高时收掉正文首行追加；`flattened` = 有折叠或按段落组降级平铺。`folded_below_level` 给出默认折叠线，`children_count` 表达普通折叠省略的直接子节数；可用 `smart_read_section(section_line=..., depth=1)` 展开。例外：只要某父节的直接子节清单会在 section 触顶截短，其全部直接子节无论多深都保留在 outline，后代逐父节判断。
- 首窗 `notices` 解释目录行格式；续读窗不重复。目录超过整次响应 40 KB 或 2000 物理行任一预算时，`truncated=true` 并回 `next_outline_from_line` 与 `remaining_entries`。
- `file_meta` 给路径、格式、解码采用的编码（`encoding`，恒小写，UTF-8 为 `utf-8`）、`size_bytes`、`char_count` 与 `line_count`；`frontmatter` 恒返回顶层标量键值 `fields`（单值按 200 Unicode 码点截短并附 `...(omitted N code points)`，键名限 120 码点，`fields` 整体 JSON 限 4096 UTF-8 字节；触发裁剪时附加可选字段 `fields_omitted_chars` 报被省略的总码点数、`fields_omitted_count` 报被整键省略的字段数），默认省去 `raw` 并报 `raw_omitted_chars`（按 UTF-16 码元计）。无文档头时 `payload.frontmatter` 为 `undefined`。`structure_quality` 默认关闭，可在配置中显式开启。无标题文档回 `structure_level: "paragraphs"`，以 `(Paragraph group N)` 作为伪目录标题。
- `reading_guide`：首窗按文档规模印出盈亏节数 `k* = floor(N×D / (D + N×E))`（`N` 节数、`D` 取 `file_meta.size_bytes`、`E` 固定单次开销 1500 字节，下界 1），并说明超过该节数后整读比逐节读更省。判定顺序：无结构（`none`）→ 无标题（`paragraphs`）→ `k* < 8` 建议内置读取器 → 其余给定位型指引。成本判据只在首窗发，续读窗仅留续读提示，末窗为空串。

### 3.3 `smart_read_section`

| 参数 | 规则 |
| :--- | :--- |
| `path`、`doc_version` | 均必填。`doc_version` 传上一响应的真实戳，或完整字符串 `"unverified"` 以跳过比对并读当前文件。响应回带真实戳。缺失、空串和 `null` 仍拒绝 |
| `heading` / `section_line` | 至少给一个；提供 `heading` 时须为 1–2500 Unicode 码位。更长的源标题请抄目录截断显示形态或改用 `section_line`；同时给时标题用于定位、行号用于校验 |
| `depth` | 可省，0–6，默认 0；1/2/… 展开对应层数的子节，受总预算约束 |
| `content_offset` | 可省，默认 0；使用上次响应的 `next_content_offset` 续读，单位是 content 字符串的 UTF-16 码元偏移 |
| `start_from_line` | 可省；从该源行所在段落起点开始交付，节首之前的内容不交付 |

- `heading` 超过 2500 码位走用法错误（`-32602`）。
- `heading` 匹配顺序：整行照抄 → 只抄标题文字 → 截断标题前缀；前三级全落空后才剥 outline 自印的 `[tags]`、`{起-止 子节数 规模}` 尾注与同名节显示序号 ` (n)` 再重跑前三级。真标题与尾注格式相撞时原样优先；多解用 `section_line` 严格就近消歧，消不了回候选。
- 同戳而坐标不一致时照读当前定位并在 `notices` 报新范围；查无回 in-band `error` 与可抄坐标。`section_line` 落在首标题前散行区时直读该区域整体原文，`section_path` 为 `null`。
- `content_offset` 与 `start_from_line` 同给时前者优先。`start_from_line` 落进子节时本次仍从当前父节节首返回，并在 `notices`/hint 给出子节直达凭据；落出本节时业务失败；从节中开始时 `notices` 明确节首之前未交付。
- `truncated=true` 时必带 `next_content_offset`；到末尾后游标为 `null`。
- 主要 payload：`content`、`content_bytes`（本次实际交付）、`direct_bytes`（本节直接内容全量）、`subtree_bytes`（含后代全量子树）、`line_range`、`section_path`、`children`、`breadcrumb`。`children[].omitted=true` 表示该子节内容本次未交付或未完整交付，不表示子节不存在。
- `children` 为文档序前缀，条数、Unicode 码点与 UTF-8 字节分别封顶 50、12000、36000，先到先停。`children_total` 与 `children_truncated` 恒回带；截短时 `children_outline_from_line` 等于父节起始行，并附 `smart_read_outline` hint 恢复全部直接子节。正文截断与子节截短相互独立。
- `paragraph_map` 仅在同时满足「正文截断、无真子节、非降级段落组、且存在 ≥ 40 UTF-8 字节候选段落」时出现。结构为 `{ total_paragraphs, sampled, paragraphs: [{ start_line, size_bytes, clue }] }`，最多 20 条（超出均匀采样并保首尾），菜单封顶 2048 UTF-8 字节。每个 `clue` 省略号前的片段上限 20 码位且按优先级从原文逐字摘取（加粗短语、链接锚文本、首句或高频词），超长时追加 `…（省 N 字）` 后缀（故完整 `clue` 字段可超 20 码位），把 `start_line` 抄进 `start_from_line` 即可跳段。
- `breadcrumb.parent/prev/next` 均为 `{line, upto, title}`：`line` 可抄给 `section_line`，`upto` 仅导航非入参，`title` 为纯标题；`siblings_total` 为同级总数。
- 标题截断尺：outline/search 锚点标题 2000 码位；section 的 `children[].title`、breadcrumb 标题和 `section_path` 各组件 200 码位，`section_path` 整链上限 2000 码位。`section_id` 仅作内部索引键，任何响应都不回带。

### 3.4 `smart_read_search`

| 参数 | 规则 |
| :--- | :--- |
| `path`、`query` | 均必填；query 为 1–1000 Unicode 码位，默认大小写不敏感 |
| `limit` | 可省，默认 20、上限 100（超出按 100 钳制） |
| `context` | 可省，默认 0，每条命中前后各 N 行，上限 50 |
| `case_sensitive` | 可省布尔，默认 `false`；为 `true` 时查询词须与命中行大小写完全一致才算命中，且关闭英文拼写变体 fuzzy 兜底层 |
| `rank` | 可省，`"bm25"`（默认）或 `"structure"`；`structure` 在 term 模式加结构奖励、正则模式按节深度排序。非法值被拒 |

- **查询语法**（直接写在 `query` 中，不含符号时与普通查询一致）：
  - `-词` **排除**：命中行含该词即丢弃。
  - `+词` **必需**：该行必须含此词；全部词带 `+` 时等价全含的 `exact`。
  - `title:词` / `body:词` / `tag:词` **字段限定**：frontmatter 块内为 `tag`，可锚定标题起始行为 `title`，其余为 `body`。可组合 `-title:词` / `+body:词`。
  - 字面 `-`、`+`、`:` 可用反斜杠转义（`\-`、`\+`、`\:`）或双引号包裹 token（引号内仍按常规切词，不做短语相邻匹配）。`http://x` 视作普通词。
  - 非法语法（`field:`、`+field:`、`-field:` 冒号后为空，或全部词均被排除）返回 `-32602`；单独字符 `+` 或 `-` 视作普通分隔符，不报错也不产生约束。
- **正则模式（`/pattern/flags`）**：整条 query 去空白后形如 `/…/flags` 时切换 JS `RegExp`（flags 子集 `i m s u`，忽略 `g`/`y`），逐行匹配不跨行。静态护栏拒绝超 200 码点、空 pattern、嵌套量词、量化交替与编译错误（返回 `-32602`）。护栏属尽力而为，不保证拦住所有灾难性回溯；请勿传入不可信 pattern。
- **`rank`**：默认 `"bm25"`；`"structure"` 在 term 模式为标题行与 tag 行加结构奖励（层级越浅奖励越大），正则模式按节深度浅→深、再按行号排序。只改排序，不改命中集合。
- **检索层次**：范围限定为 `path` 指定的单文档。BM25 主层有命中即返回；零命中时启用英文拼写变体 fuzzy 兜底（CJK 不扩模糊，两层不混合）。无同义改写或向量语义召回。
- **`case_sensitive`**：设为 `true` 时按原样大小写比对并关闭 fuzzy 兜底；CJK 无大小写，两种模式结果一致。
- **截断与聚焦**：`total_hits` 为全文档命中总数，`shown_hits` 为本次交付数，受 `limit` 与整响应 40 KB 双闸限制。长命中行围绕命中点聚焦，省略处以 `…` 或 `…[+N matches]…` 表示。`context_delivered` 恒回带请求值、实际交付上下文行数和是否被预算裁减。空命中为成功的空清单，不是错误。

### 3.5 拒绝与降级路径

- 非 Markdown 扩展名、二进制魔数、超文件大小、白名单越界、文件不存在或不可访问，均走业务失败响应；未读到文件时 `structure_level: "none"`。
- 无标题不等于失败：能解析但无章节树时按段落分组，回 `paragraphs` 与 `structure_level_reason`；空文件写入 `structure_level: "none"` 与 `structure_level_reason: "Empty file; no readable content"`（并非 `error`：`outline` 成功返回空目录，`search` 返回 0 命中且 CLI 退出码为 1，仅 `section` 返回业务 `error`）。
- 配置文件 JSON 或安全字段（`allowedDirs`、`maxFileSizeBytes`）类型无法解读时 fail-closed；便利配置字段写错只回退默认并输出 stderr 提醒，不改变读取契约。

---

## 四、限制、编码与配置文件

<a id="budgets-and-limits"></a>
### 4.1 硬限制与默认边界（v1）

- 只支持 `.md` / `.markdown`；伪装成 `.md` 的二进制、PDF、ZIP 会被魔数嗅探拦截。
- 单文件默认 ≤ **2 MiB**（按 `stat` 字节数判定，超限不读入内存即拒绝；可通过配置项 `maxFileSizeBytes` 调大或调小，须为正整数；属安全字段，非法值会触发 fail-closed 拒绝读取）。
- 零网络、不改文档且无落盘解析缓存：解析缓存仅存进程内存，重启即清空（§4.3 可选元数据遥测默认关闭，仅在显式开启时写本地指标日志）。

### 4.2 默认预算与缓存参数

真源位于 `src/config.ts`，下表列出各行为对应的控制门槛：

| 行为 | 控制门槛 |
| :--- | :--- |
| 单窗目录容量 | 双闸先到先停：整次响应 ≤ 40 KB + 目录 ≤ 2000 物理行 |
| 大目录自动折叠骨架 | 条目数 > 80 时默认铺开前 2 层；会在 section 截短子节清单的父节例外保留全部直接子节 |
| 单次 section 直接子节清单 | 文档序前缀，≤ 50 条、≤ 12000 码点、≤ 36000 UTF-8 字节，先到先停；截短后经 outline 恢复 |
| 单节正文续读切分 | 18000 UTF-8 字节或 6000 码点，先撞先停；`depth` 展开总 48000 字节或 16000 码点（受 40 KB 整响应闸约束） |
| 单次搜索命中数 | 默认 20 条、上限 100 条与整次响应 ≤ 40 KB 双闸先到先停；`context` 上限 50 |
| 内存解析缓存 | 5 分钟 TTL + 64 MiB 字节闸；进程内唯一的共享状态 |

<a id="config-and-encoding"></a>
### 4.3 用户配置文件：`~/.smartread/config.json`

安全边界与便利开关通过配置文件管理，不读环境变量：

```json
{
  "allowedDirs": ["/path/to/docs", "/path/to/projects"],
  "maxFileSizeBytes": 524288,
  "telemetry": { "enabled": true },
  "outlineFirstLineEnabled": true,
  "outlineFirstLineChars": 40,
  "tagTokenizer": "icu",
  "encodingDetector": "off"
}
```

- **文件不存在 = 全放行**（个人使用零摩擦）。
- **文件存在但解析失败（JSON 语法错或安全字段 `allowedDirs` / `maxFileSizeBytes` 非法）= 拒绝一切读取并报错**：安全边界采用 fail-closed。
- 路径比对前先 `realpath` 解析，防止符号链接越界；Windows 下大小写与斜杠方向已归一。
- `allowedDirs` 支持 `~` 展开主目录（`~/docs`、`~\docs`、`~`）；不展开 `~user`、`$HOME`、`%USERPROFILE%`。展开仅作写法便利，不将路径圈禁在主目录内。
- 便利字段（`telemetry` / `structureQuality` / `outlineFirstLineEnabled` / `outlineFirstLineChars` / `tagTokenizer` / `encodingDetector`）写错时只回退默认并在启动时通过 stderr 逐条点名。`telemetry` 与 `structureQuality` 须写为 `{ "enabled": true }` 对象形态。
- `tagTokenizer`（大纲 tags 切词策略，默认 `icu`）：`icu` 使用 Node 内置 `Intl.Segmenter`，零依赖；`jieba` 从 SmartRead 安装目录或 `~/.smartread` 配置目录探测 `@node-rs/jieba`（不从任意 `cwd` 加载；未内置，缺省回退 `icu` 并在 stderr 提醒）；`auto` 有则用、无则静默回退 `icu`。
- `encodingDetector`（可选旧编码探测，默认 `off`）：`off` 不加载探测器，非 UTF-8 回退 GB18030；`chardet` 从 SmartRead 安装目录或 `~/.smartread` 配置目录探测 `chardet`（不从任意 `cwd` 加载；未内置，缺省回退 GB18030 并提醒）；`auto` 有则用、无则静默回退 GB18030。
- 开启遥测后，日志按日写入 `~/.smartread/metrics/YYYYMMDD.jsonl`（仅记元数据，不记文档内容，写失败静默）。可用 `pnpm run analyze:metrics [天数=7]` 查看周期报告。

### 4.4 编码支持

零依赖按固定顺序解码字节：

1. **先嗅 BOM**：`EF BB BF` → UTF-8、`FF FE` → UTF-16LE、`FE FF` → UTF-16BE（均剥 BOM）。BOM 嗅探先于二进制嗅探，UTF-16 文件不会因 NUL 字节被误判为二进制。
2. **无 BOM**：严格 UTF-8 解码，合法 UTF-8 不加 notice。
3. **非合法 UTF-8**：默认按 **GB18030** 解码（兼容 GBK），每个非 UTF-8 解码附英文 notice 说明所用编码。
4. **可选旧编码探测**：处理 Big5 / Shift-JIS 等编码时，可自行安装 `chardet` 并设 `"encodingDetector": "auto"`（或 `"chardet"`）；仅当编码落在已知集合且置信度 ≥ 0.6 时采信，否则回退 GB18030。
5. **不可解码与 UTF-32**：既非 UTF-8 也非 GB18030 时业务失败，不输出乱码；UTF-32 BOM（`FF FE 00 00` / `00 00 FE FF`）直接拒读。

三个工具均通过 `notices` 报告非 UTF-8 编码，`smart_read_outline` 另在 `payload.file_meta.encoding` 输出小写编码名。

### 4.5 实验性开关

- **目录追加叶子节首行（`outlineFirstLineEnabled`，默认关闭）**：开启后，叶子节（`children_count === 0`）与降级段落组在目录行下另起一行显示正文前 40 字（可用 `outlineFirstLineChars` 调整）及该句行号。有子节的父节不追加。用于评估首句线索对选节准确率的影响。
- **结构质量评分（`structureQuality: { "enabled": true }`，默认关闭）**：在目录响应中附加 `structure_quality`（四项文本统计指标加权总分与采样建议）。当前处于实验性旁路观察阶段——语言不变性对照显示四项指标对中文与中英混排文档存在系统性压低，口径校准完成前不触发目录折叠。

---

## 五、v1 范围边界

- **语义检索（同义改写召回）**：v1 仅提供 BM25 主层、CJK bigram/单字索引与英文编辑距离兜底，不做同义改写与向量召回，留待 v2 评估。
- **本地语义模型**：v1 不内置，避免包体、跨平台 CI 与首搜延迟成本。
- **多格式文档**：仅支持 Markdown。
- **写回与编辑**：工具只读，所有修改交由原生编辑工具。

---

<a id="benchmarks"></a>
## 六、性能基准与实测数据

SmartRead 统一以精确 UTF-8 字节计量，不使用随模型漂移的 token 估算。其中 §6.1 为仓内可直接复现的确定性基准；§6.2 为在仓外 3 份真实文档上的历史实测记录（汇总数据录于下方链接的 IMPL 文档，`bench/out/` 下的原始运行 JSON 未入库）。

### 6.1 合成语料基准（`pnpm run bench:gen && pnpm run bench:perf`）

基于 `scale=1` 语料经 `bench/measure-perf.ts` 实测的确定性字节读数：

| 语料（`bench/corpus/`） | 全文规模（UTF-8 B） | SmartRead 输出（UTF-8 B） | 占全文比例 | 说明 |
| :--- | ---: | ---: | ---: | :--- |
| `structured-chapters.md`（1,040 节） | 1,239,972 | 9,339（目录正文）/ 11,446（完整 MCP 信封 `JSON.stringify(envelope)`） | 0.75% / 0.92% | 240 条折叠骨架，1 窗交付完毕 |
| `flat-prose.md`（600 段无标题散文） | 154,820 | 715（降级目录正文） | 0.46% | 降级为 19 个段落组，1 窗交付 |
| `wide-siblings.md`（1 个根下 300 条同级节，共 301 节） | — | 490（单节响应体） | — | 目标节 `siblings_total=299` 下 breadcrumb 恒为 4 字段；目录 1 窗交付 |

### 6.2 仓外真实文档三组问答历史评测实录（`bench/eval/run.ts --corpus-root=<目录>`）

历史实测记录见 [docs/tech/impl/20261103_IMPL_批C真实任务评测台.md](tech/impl/20261103_IMPL_批C真实任务评测台.md)（2026-11-03 @ `3bc8b4b`，3 份仓外真实文档 / 9 道问答，默认 `outlineFirstLineEnabled=false`；复跑需提供 `--corpus-root=<本地语料目录>` 指向 `bench/eval/cases.json` 中的 3 份文档，且 `bench/eval/cold-start.ts` 另需本机安装 Claude CLI）：

| 策略组 | 公共总字节 | 含 MCP 固定注入总字节（含 `tools/list` + `instructions`） | 平均轮次 | 确定性离线证据命中 |
| :--- | ---: | ---: | ---: | ---: |
| `full`（整文件读取） | 401,084 | — | 1.00 | 9/9 |
| `atomic`（行搜 + 固定行窗） | 71,415 | — | 2.00 | 7/9 |
| `smartread`（默认 `outlineFirstLineEnabled=false`） | 103,597（较 `full` −74.2%） | 195,694（较 `full` −51.2%） | 2.22 | 7/9 |

- 同 9 题真实 Claude Code 冷启动实测（`bench/eval/cold-start.ts`，仅暴露三工具 MCP、每题单次尝试）：首次工具调用合法 **9/9**，发起 section 的 8 题首次即覆盖全部证据 **8/8**（另 1 题仅靠 `smart_read_search` 即拿足证据），最终回答语义正确 **9/9**。
- 固定开销口径说明：`195,694` B 将每题单次冷启动的 `tools/list` 与 `instructions` 重复计入；实际多轮 MCP 会话中该开销只在握手时付一次，而采用 CLI Agent Skill（`npx skills add metal-huang/smart-read`）则零常驻 MCP schema 开销。
- 检索字段限定降噪（[docs/cr/20261121_CR_五项改进效果对抗审查.md](cr/20261121_CR_五项改进效果对抗审查.md)，2026-11-21 @ `b916db8`，134 KB / 1,663 行真实文档）：`title:` 限定将命中噪声由 `308 → 3` 条、响应由 `23,755 B → 810 B`（属确定性降噪/省字节收益；Agent A/B 实测未观测到调用轮数减少，故不宣称省轮次）。

---

<a id="design-docs"></a>
## 七、仓内设计文档与开发命令

以下设计文档仅存源码仓，不随 npm 包分发：

- [docs/tech/DECISIONS.md](tech/DECISIONS.md) — 裁定总账：每条裁定的主题、方案出处、落地记录与现行状态
- [docs/tech/内部审查索引.md](tech/内部审查索引.md) — 内部审查索引：映射文档中的审查条目到落点文件
- [docs/prd/20260914_PRD_结构感知渐进式文档阅读.md](prd/20260914_PRD_结构感知渐进式文档阅读.md) — 产品需求、接口契约与验收标准
- `docs/design/` — 各里程碑的设计裁定
- `docs/tech/impl/` — 分批实现记录、校准值与踩坑
- [AGENTS.md](../AGENTS.md) — 协作硬约束

**本地开发与门禁**：

```bash
pnpm install --frozen-lockfile
pnpm run build                 # 改动 src/ 后须重新构建 dist/cli.js 与 dist/index.js
pnpm run dev                   # 启动 stdio 开发进程
pnpm run check:fast            # 秒级基础检查
pnpm run check                 # 默认全量门禁（始终跑确定性性能守卫；不走 --staged 分支）
node gate/check.mjs --staged   # 与 .husky/pre-commit 完全相同（含纯文档快速通道与暂存区格式检查）
pnpm run check:full            # 增加构建、knip 与完整性能守卫
pnpm run bench:gen && pnpm run bench:perf   # 生成语料并运行性能基准
```
