# SmartRead

[![CI](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml/badge.svg)](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/smart-read)](https://www.npmjs.com/package/smart-read)
[![node](https://img.shields.io/node/v/smart-read)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/smart-read)](https://github.com/metal-huang/smart-read/blob/main/LICENSE)

[English](https://github.com/metal-huang/smart-read/blob/main/README.md) · 中文

**结构感知渐进式文档阅读工具**（统一命令 `smart-read`，同时提供终端 CLI 与 MCP stdio 服务）：先给目录，再按你点的那一节给正文，或用 search 先定位再下钻。方向与 RAG 相反——不在写入时切好块存进库，而是**读取时按文档结构现切**，所以没有任何向量库、没有网络调用、没有落盘缓存（解析缓存只在内存里）。分发产物依赖全部打进 bundle、零运行时依赖，装它不会在你机器上展开一棵依赖树。

每次响应只交付当前需要的目录窗口、章节片段或命中清单；**内容预算按 UTF-8 字节与 Unicode 码元双闸（先撞先停）**，整响应预算仍是单字节 40 KB，规模与截断都用真实游标表达，不靠 token 估算。

```
smart_read_outline ──目录（一行一节）──▶ 你挑一行
        ▲                                      │
        │                        把那一行照抄回来：标题 + 尾注 {起-止}
   续读游标（也是行号）                            ▼
                                   smart_read_section ──▶ 只有那一节的正文
```

> **下钻只需照抄目录那一行**：`heading`（那一行的标题文本）+ `section_line`（同一行尾注 `{起-止}` 的起始行），**标题与行号至少给一个**；再带上响应回带的 `doc_version` 版本戳，**照抄回传即是并发校验**。没有戳时，section 只接受完整字符串 `"unverified"`：读当前磁盘文件并回带真实戳。缺字段仍拒绝。`upto` 入参已删——结束行照常印在尾注与面包屑里供导航，但不是入参。同一戳内坐标对不上时不拒读，而是在 `notices` 里告诉你它现在在哪几行；**真实戳与当前版本不符时本次调用直接失败**，请重取目录拿新戳。

---

## 一、接上它（三分钟）

**Node ≥ 20。** 统一命令 **`smart-read`** 同时承接命令行阅读与 MCP stdio 服务（`smart-read serve`）。

**Claude Code（一条命令，经 `npx` 零安装接入）**

```bash
claude mcp add smartread --scope user -- npx -y smart-read serve
```

**通用 MCP 配置（`.mcp.json` / Claude Desktop 等同形）**

```json
{
  "mcpServers": {
    "smartread": {
      "command": "npx",
      "args": ["-y", "smart-read", "serve"]
    }
  }
}
```

**或全局安装，CLI 与 MCP 一起用：**

```bash
npm install -g smart-read
smart-read docs/guide.md        # 终端看文档目录
smart-read serve                # 启动 stdio MCP 服务
```

**从源码克隆本地运行**：`npm install && npm run build`，在客户端指向 `node "<repo>/dist/cli.js" serve`（也兼容直接 `node "<repo>/dist/index.js"`）。`<repo>` 换成仓库绝对路径（Windows 例：`C:/path/to/smart-read`，macOS/Linux 例：`/path/to/smart-read`）。会话里 `/mcp` 应看到 `smartread` connected 与三个工具；没看到就重启一次客户端。

**只在本仓里试**：`npm run dev` 起 stdio 进程，或直接用 `npx tsx` 调 handler（见 `bench/measure-perf.ts` 的用法）。改过 `src/` 之后**必须 `npm run build`**——它跑的是 `dist/cli.js` / `dist/index.js`，提交前钩子不会替你构建。

**大文档或多节 Markdown 默认 outline 优先**：浏览或阅读多节/较长的 `.md`/`.markdown` 文件（通常 > 200 行或 > 8 KB）时先取目录再按需下钻，已有明确查找目标时直接 search。**以下三类直接用内置读文件工具更合适**：不足约 200 行 / 8 KB 的短文档（一轮直读比目录+下钻更省）、非 Markdown 文件、以及任务本身必须逐字拿到全文（全文翻译、逐行校对、逐字审计）。Server instructions 与工具描述表达的是默认偏好，不是覆盖用户明确指令的硬约束。

**推荐用法——按任务决定由谁来读：**

- **一次性消化大文档**：派独立子会话或子代理做渐进式阅读。任务书里显名 `smart_read_outline`、`smart_read_section`、`smart_read_search`，并要求最终报告必须附原文引用与真实行号；主会话只收最终报告，不接收中间阅读输出。
- **交互式讨论**：主会话直接用这三个工具渐进读，让每轮追问决定下一步取目录、下钻还是搜索。

### 1.1 同样的三个动作，从终端用（`smart-read`）

同一个 **`smart-read`** 命令既给终端人/脚本/管道用，也通过 `smart-read serve` 给 Agent 提供 stdio MCP 服务。两边走同一套解析与渲染代码，所以同一份文件的同一节，两边字节相同。

```bash
smart-read file.md                     # 文档地图（目录），不含正文
smart-read file.md "章节标题"            # 按标题读该节
smart-read file.md --line 120          # 读第 120 行所在的那一节
smart-read file.md --search "关键词"     # 搜索，一条命中一行
smart-read file.md "章节标题" > out.md   # 用 shell 重定向存文件
```

**不想挂载 MCP，直接让编码 Agent 通过终端调 CLI？** 仓库自带配套 [Agent Skill（`skills/smart-read/SKILL.md`）](https://github.com/metal-huang/smart-read/blob/main/skills/smart-read/SKILL.md)，零常驻 MCP 工具描述开销，按需触发渐进式阅读：

```bash
npx skills add metal-huang/smart-read
```

| CLI | MCP 工具 |
| :--- | :--- |
| 无动作参数 | `smart_read_outline` |
| 位置参数标题，或 `--line` | `smart_read_section` |
| `--search` | `smart_read_search` |

参数名沿用 MCP 入参：`--depth`、`--content-offset`、`--start-from-line`（section）；`--context`、`--limit`、`--rank bm25|structure`（search）；以及 `--include-hints`（outline，透传给同一 handler；但 hint 本身不打印到 stdout，CLI 只输出目录文本）。

**输出是纯文本，不是 JSON。** CLI 剥掉 JSON 外壳，打印的就是 MCP payload 里那段文本——目录行保留 `{起-止 子节数 规模}` 尾注与 `[tags]`，section 输出是该节正文原文，search 输出是原样的命中清单。stdout 上不出现 `structure_level`、`doc_version`、`payload_bytes`、hint 或 notice；那些字段在 MCP 里的作用是让一份响应同时表达成败、并发校验与降级，而 CLI 用退出码与 stderr 表达同样的事。没有 `--json` 模式——需要结构化字段就用 MCP。

**退出码**：`0` 成功（含"文档没有标题结构"这类正常降级），`1` 业务查无（章节找不到、搜索无命中、行号落在所有节之外），`2` 用法或环境错误（参数不合法、文件不存在或不可读）。诊断只走 stderr，stdout 因此能直接喂给 `head`、`grep`、`sed`、`wc`。

**CLI 只读，不写任何文件。** 输出走 stdout，诊断走 stderr；要留住结果，由调用方用 shell 重定向（`smart-read docs/a.md "Setup" > out.md`）。没有 `-o` 选项（2026-11-16 移除）——传它会按未知旗标退出 `2`。写文件交给重定向，CLI 因此不持有任何写路径，也就没有任何办法覆盖它正在读的那份文档。

---

## 二、调用与响应长什么样

以下是按当前响应契约整理的节选示例；`doc_version`、`payload_bytes`、行号与命中数均随文档变化，不能照抄其中的动态值。

**1）通用阅读先取目录：**`smart_read_outline({ path: "docs/prd/....md" })`

```jsonc
{
  "doc_version": "0cf1b7351f09",           // 版本戳，响应回带；下钻时必带（照抄回传即是并发校验）
  "structure_level": "full",   // 结构提取程度：full=章节树可用 / paragraphs=无标题结构按段落分组 / none=没有任何结构
  "payload_bytes": 1820,                    // 只量 JSON.stringify(payload) 的 UTF-8 字节，不是整份响应，也不是文件大小
  "payload": {
    "file_meta": { "path": "D:/repo/docs/prd.md", "format": "markdown", "encoding": "utf-8", "size_bytes": 62345, "char_count": 20345, "line_count": 410 },
    "frontmatter": {
      "fields": { "title": "PRD：SmartRead MCP", "draft": "false" },
      "raw_omitted_chars": 412   // 默认不返回原文；此值等于文档头原文全长。传 frontmatter_raw=true 才回带 raw（仍受 4000 字符上限截断）
    },
    "structure": {
      "total_sections": 30, "max_depth": 3,
      "truncated": false, "next_outline_from_line": null, "remaining_entries": 0,
      "presentation": { "form": "tree", "folded_below_level": null, "encoding": "markdown" },
      "outline": "# PRD：SmartRead MCP —— 面向 Agent 的结构感知渐进式文档阅读工具 {1-410 8 28200} [裁定, v1, 标题, 大纲, 行号]\n## 第一部分：背景与动机 {9-81 5 3200} [部分, 动机, 背景]\n### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]"
    },
    // structure_quality 默认不返回（实验性特性，2026-10-16）。开启方法见下方配置文件一节。
    // 开启后形如：{ "score": 0.47, "strategy_hint": "...", "metrics": { "heading_density": 1.24, ... } }
  },
  // next_actions_hint：默认只含功能型 hint（截断时的续读游标、frontmatter 补取、折叠展开），
  // 不附固定教学样例。传 include_hints=true 才追加可照抄的样例，例如：
  //   "smart_read_section(section_line=1, depth=0, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")",
  //   "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"
  "notices": ["Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes"]
}
```

**目录行怎么读**（这是本工具唯一需要你学会的语法，一行一节）：

```
### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]
└── 标题原文，逐字等于源文件那一行 ──┘└起-止 ┘ │ │    └ 该节子树规模（UTF-8 字节数直印）
                                            │ └ 子节数：0 = 叶子；>0 = 还有更深的没展开
                                            └ 起始行 = 下钻入口（这一行的标题文本同样是入口）
尾注后的 [..] = 该节的补充线索词 tags：top 5、词频降序、每个 ≤20 字符，只含正文里超出标题的词
（用 tags 判断这节额外讲了什么、要不要下钻；某节 tags 为空说明该节内容基本被标题覆盖，就不印）
```

- **同名节带显示序号**：同一父节下同一标题文本出现 ≥2 次时，从**第 2 个**起在标题后印 ` (n)`，第 1 个不加（不给普通文档制造无谓 diff）。例如日志类文档里 30 个同名节会印成 `## Tool: read`、`## Tool: read (2)`、…、`## Tool: read (30)`，抄任意一行回来都能唯一定位。序号只是**显示形态**：内部 `section_id`（2026-11-27 起已不出网）、`title` 元数据、匹配用的原文标题都不变；它是自印格式，抄整行（带尾注与 tags）回来时与尾注一并剥掉再匹配。只抄 `## Tool: read`（不带序号）仍会回候选，服务端不猜。
- tags 里的**代码块词会被降权或剔除**：每个候选词统计"落在代码块（围栏 / 缩进）与行内代码里的出现次数 ÷ 本节出现次数"，占比 ≥ 0.8 即视为代码词（默认剔除）。这条机制**不认任何词表**——日志文档里 JSON 参数的 `path`/`type`/`description` 因此自动消失，换成 Python 的 `args`/`kwargs` 或 SQL 的 `select`/`from` 同样生效；只出现在正文里的词不受影响。
- 标题**不美化**：闭合井号 `## 标题 ##`、多余空格、行内标记一律原样保留，setext 标题（下面压 `====` 那种）就没有井号——因为"这一行逐字等于源文件那一行"比好看值钱。唯一的例外是**超长标题**：超过 2000 码位只留前 2000，并加 `...(over 2000 code points; truncated)`；实际发生截断时 notices 会说明，截断后的标题仍能抄回 `heading`。
- 层级看井号，我们**不按深度补写**；`{}` 从**行尾往前**剥，所以标题里自己写成一串 `{5-24 4 2629}` 也能完整还原。

**2）取那一节的正文：**`smart_read_section({ path: "docs/prd/....md", section_line: 11, doc_version: "<第 1 步回带的戳>" })`——或者只把标题抄回来 `smart_read_section({ path: "docs/prd/....md", heading: "### 1.1 要解决的问题", doc_version: "..." })`，标题与行号至少给一个，两个都给时以标题定位、行号当核对。**要从这里学两句**：目录那一行里不含文档坐标，所以 **`path` 必填**——它就是这次读哪份文档的锚；**`doc_version` 同必填**——它就是"你手里坐标取自哪个版本"的戳，outline/search 响应回带，照抄即可。完整字符串 `"unverified"` 是唯一的跳过比对写法，响应随后回带真实戳。真实戳对不上时本次调用直接失败，请重取目录拿当前版本的戳重试。

返回 `content`（含标题行原文）、`line_range`、`section_path`、`breadcrumb`、受多闸约束的 `children` 前缀与字节统计。正文超过单节内容预算（默认 **6000 码元或 18000 UTF-8 字节，先撞先停**）就切在段落边界并给 `next_content_offset`，回传即续读；子节导航清单若被截短，则由 `children_outline_from_line` 转 outline 恢复，两类截断信号各管各的。**平铺（无子节）超长节**被截断时，payload 还会带一份 `paragraph_map` 段落线索菜单（见 §3.3）：每段一条 `{start_line, size_bytes, clue}`，可用 `start_from_line` 直接跳段、不必盲翻页。每个 `clue` 都是从该段原文逐字摘出的片段（加粗短语 / 链接文字 / 首句 / 高频词），**不是摘要**；它只用来定位，判断某段讲什么以正文为准。

**版本戳与坐标是两件事，不能混为一谈：**

- `doc_version` 与当前版本一致：若 `section_line` 只是抄错或与标题指向的当前起始行不一致，仍按标题定位照读，并在 `notices` 报当前范围。
- `doc_version` 与当前版本不符：本次调用直接业务失败，不重读旧坐标；按 hint 重取目录获得新戳后再试。`"Unverified"`、首尾空白和 `"latest"` 都是普通不符，不是哨兵。
- `doc_version` 恰好是 `"unverified"`：section 跳过比对并读当前磁盘文件。响应回带真实 12 位戳，不回带哨兵，并在 `notices` 说明调用方声明未比对。下次原样回传该真实戳。真实戳一致时不加这条 notice。outline 续读仍要上一窗真实戳，search 多传 `doc_version` 仍拒绝。

例如同戳内的坐标提示形如：

```text
The supplied coordinate (line 4) does not match this section's current coordinates (the file version is unchanged because doc_version matches the current version): "1.1 要解决的问题" now spans lines 7-9; content was read anyway
```

同名节有多处且无法靠行号唯一消歧时不猜，回候选清单让你补行号。

**3）在文档里定位一个词：**`smart_read_search({ path: "docs/prd/....md", query: "反向 RAG", limit: 3 })`——search 的职责是**定位**不是阅读：返回 grep 式命中清单，一行一条 `行号 方式: 原文`、按相关度降序，所属节变化处印一行锚点（`## 标题 {起-止}`）。无章节归属的命中前面印一行区域标签——命中行落在 frontmatter 块内印 `[frontmatter]`，落在首个标题之前、frontmatter 之外印 `[preamble]`。响应节选：

```jsonc
{
  "structure_level": "full",   // 结构提取程度：full=章节树可用 / paragraphs=无标题结构按段落分组 / none=没有任何结构
  "payload_bytes": 612,                    // 只量 JSON.stringify(payload) 的 UTF-8 字节
  "payload": {
    "query": "反向 RAG",
    "total_hits": 8, "shown_hits": 3, "truncated": true,
    "results": "### 1.2 产品定位：反向 RAG {23-41}\n23 exact: ### 1.2 产品定位：反向 RAG\n25 exact: RAG 与 SmartRead 是同一问题的两种相反时序——...\n27 exact: - **RAG 在写入时切**：...",
    "context_delivered": { "requested": 0, "lines": 0, "trimmed": false }
  },
  "next_actions_hint": ["smart_read_section(section_line=23, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")", "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"],
  "notices": ["Found 8 hits, but limit=3 returned only the first 3. Raise limit or narrow the query"]
}
```

检索先跑 BM25 主层（中文按 bigram，索引另补 CJK 单字）；全文档零命中时才用英文编辑距离扩展，兜底层不扩 CJK。命中行的 `方式` 不是算法名，而是行级判读：`exact` = 该行含全部查询词、`partial` = 只含部分查询词、`fuzzy` = 英文拼写变体兜底命中。主层与兜底层不混合。命中行号本身就是定位凭据——`smart_read_section(path, section_line=23, doc_version=...)` 一次调用拿回那节正文与全局位置。默认只给命中行，要看前后文传 `context=N`（每条前后各 N 行，上限 50）；`limit` 默认 20、上限 100，与整次响应 40 KB 双闸先到先停。长命中行按命中点聚焦，省略处以 `…` 或 `…[+N matches]…` 呈现；出现时 notices 会解释。查无命中给空清单加换词建议，不报错。无章节归属的命中不印锚点，改在其前印一行区域标签——命中行落在 frontmatter 块内印 `[frontmatter]`，落在首个标题前、frontmatter 之外印 `[preamble]`；同一区域连续命中只印一次、区域切换再印，标签是纯文本、不作定位凭据、不参与打分。它们的命中行号照样能下钻——section 直接返回该区域整体原文（它不是章节，`section_path` 为 null）。

**4）没有结构的文档也照样给地图**（`structure_level` 换成 `paragraphs`，原因写在 `structure_level_reason`）：

```jsonc
{ "structure_level": "paragraphs", "structure_level_reason": "No heading structure detected; grouped by paragraphs",
  "payload": { "structure": { "outline": "(Paragraph group 1) {1-9 0 381}\n..." } } }   // 节选：响应包装其余字段与上方完整示例同形
```

**5）不该读的文件，它明确拒绝且不发内容**（`payload: null`，走业务响应包装，协议层不报错）：

```jsonc
{ "structure_level": "none",                                    // 没读到文件 ⇒ 没有提取出任何结构（真话）
  "error": "Only Markdown (.md / .markdown) is supported in v1; received extension .json. Convert it to .md or use the native Read/Grep tool" }
```

**看失败响应只认 `error` 有没有**：`structure_level` 只说"提取出多少结构"，与成败无关——查无一份结构完好的文档会回 `structure_level: "full"` + `error`，别把前者读成"这份文档没结构"（那正是把"不知道"硬填成"没有"的旧口径害处）。

---

## 三、三工具完整契约

### 3.1 共用规则：路径、版本戳与响应

- `path` 对三个工具都必填。优先用绝对路径；相对路径按客户端 roots 解析：恰好一个根命中就读那份，多根命中回候选绝对路径，零命中回文件不存在并列 roots。客户端不支持 roots 或根列表为空时退回服务端 cwd，并在 notices 声明最终路径。roots 只是便利锚点，白名单仍作用于最终路径。
- `doc_version` 是 CAS 版本戳，不是定位凭据。section 必填；outline 只有带 `outline_from_line` 续读时必填；search 不需要入参，但响应照常回带供后续 section 使用。戳不符时所有依赖旧戳的调用都业务失败。section 另接受完整字符串 `"unverified"`：调用方显式声明未比对时，读当前磁盘文件，响应回带该文件的真实 12 位戳（不回带哨兵）并加一条 notice。缺字段仍拒绝。outline 续读和 search 不接受该哨兵。
- 成功响应没有 `error`；业务失败有 `error`，不向协议层抛异常。只有 zod strict 校验失败、缺按动作必填参数等用法错误走 `-32602`。`structure_level` 在成功与失败响应中都只表达结构提取程度。
- 顶层 `payload_bytes`（2026-11-12 由顶层 `size_bytes` 改名，不留别名）只是 `JSON.stringify(payload)` 的 UTF-8 字节数，不是整份响应，也不是文件大小。`file_meta.size_bytes` 才是磁盘文件字节（I/O 参考：随源文件编码而变），`file_meta.char_count` 是整个解码文档的 Unicode 码点数（含 frontmatter 与换行符/CR）、`file_meta.line_count` 是整个文档的总行数（两者都不随编码变，衡量内容量）；目录行、`children[].size_bytes`，以及 section 的 `content_bytes` / `direct_bytes` / `subtree_bytes` / `remaining_bytes` 保持原名，同样是精确 UTF-8 字节。`next_actions_hint` 只给本次可直接照抄的下一步调用；`notices` 解释本次实际发生的折叠、截断、降级、路径解析或呈现，不是静态字段字典。

### 3.2 `smart_read_outline`

| 参数 | 规则 |
| :--- | :--- |
| `path` | 必填，目标 `.md` / `.markdown` 文件 |
| `outline_from_line` | 可选续读游标，源文件 1-based 行号；从该处继续给目录 |
| `doc_version` | 带 `outline_from_line` 时必填，原样回传上一窗的戳 |
| `frontmatter_raw` | 可选布尔，默认 `false`。为 false 时 `payload.frontmatter.raw` 不返回、`raw_omitted_chars` 等于原文全长；为 true 时回带逐字原文（仍受 4000 字符上限截断） |
| `include_hints` | 可选布尔，默认 `false`。为 false 时 `next_actions_hint` 不附固定教学样例（`smart_read_section` 下钻样例与 `smart_read_search` 样例）；功能型 hint 无条件保留，无任何 hint 时该字段整体省略。为 true 时逐字追加两条教学样例 |

- 目录一行一节：`title {start-end children_count size_bytes}`，可再跟 `[tags]`。`start/end` 是源文件真实行号，`children_count` 是直接子节数，`size_bytes` 是该节整棵子树的 UTF-8 字节数直印；tags 是正文超出标题的补充线索词。
- **同名节显示序号**（2026-11-22）：同一父节下同一标题文本出现 ≥2 次时，第 2 个起在标题后印 ` (n)`，第 1 个不加。它只改显示：内部 `section_id`（2026-11-27 起已不出网）、`title`、匹配用的原文标题都不变；抄 `heading="Tool: read (2)"` 能唯一定位第 2 个，只抄 `heading="Tool: read"` 仍回候选（不猜）。无重名的普通文档目录逐字节不变。
- tags 的**代码块词**（2026-11-22）：候选词若「落在代码块 / 行内代码里的出现次数 ÷ 本节出现次数」≥ 0.8，按代码词处置（默认剔除，可配成只降权）。机制不认词表，`path`/`type`/`description` 这类 JSON 键名与任何语言的代码关键字因此自动消失；只出现在正文里的词不受影响。
- `presentation.form`：`tree` = 未折叠、未瘦身的完整树呈现；`compact` = 导航成本过高时收掉正文首行追加；`flattened` = 有折叠或按段落组降级平铺。`folded_below_level` 给出默认折叠线，`children_count` 表达普通折叠省略的直接子节数；这些子节可用 `smart_read_section(section_line=..., depth=1)` 展开。例外是：只要某父节的直接子节清单会在 section 触顶截短，其全部直接子节无论多深都保留在 outline；后代仍逐父节判断，不整棵展开。实际折叠 notice 会说明这一例外。
- 首窗 notices 解释目录行格式；续读窗不重复。目录超过整次响应 40 KB 或 2000 物理行任一预算时，`truncated=true` 并回 `next_outline_from_line` 与 `remaining_entries`，把游标和戳原样回传续读。
- `file_meta` 给路径、格式、解码实际采用的编码（`encoding`，恒定出现且小写；UTF-8 文件为 `utf-8`）、`size_bytes`、`char_count` 与 `line_count`；`frontmatter` 单独给文档头。`size_bytes` 是磁盘原始字节（I/O 参考：随源文件编码而变）；`char_count` 是整个解码文档的 Unicode 码点数（含 frontmatter 与换行符/CR，`for...of` 计，emoji 记 1 而非 2），不随编码变；`line_count` 是整个文档的总行数，与行号坐标一致（最大合法行号 = `line_count`）。它恒返回 `fields`（顶层标量键值）。默认**不**回带逐字原文 `raw`，以省下每次 outline 的固定成本；此时 `raw_omitted_chars` 等于原文全长——你仍能据此看出文档头有多重、要不要再要。传 `frontmatter_raw=true` 才同时回带 `raw`（仍受 4000 字符上限截断），此时 `raw_omitted_chars` 报未交付的字符数（完整即 `0`）；只要有未交付部分，就会附一条可照抄的 `smart_read_outline(..., frontmatter_raw=true)` 提示。无文档头时 `payload.frontmatter` 在两种参数下都是 undefined。`structure_quality` 是**实验性特性，默认关闭**（2026-10-16）：需在配置文件里 `"structureQuality": { "enabled": true }` 显式开启，开启后给评分（`score`）、策略提示（`strategy_hint`）与四项文本指标。无标题文档回 `structure_level: "paragraphs"`，以 `(Paragraph group N)` 作为伪目录标题，不把它冒充真实章节。
- `next_actions_hint` 只给可直接照抄的下一步调用。默认**不附固定教学样例**（`smart_read_section` 下钻样例与 `smart_read_search` 样例），冷启动改由工具描述与 server instructions 承担，省下每次 outline 重复付的固定教学成本。功能型 hint 无条件保留：截断时的续读游标、frontmatter 原文未交付时的补取提示、折叠时的展开提示；都不适用时 `next_actions_hint` 整体省略。传 `include_hints=true` 才逐字追加两条教学样例（2026-11-17）。
- `reading_guide`（裁定 34）是这份文档的用法判定，不是规模复述：首窗按文档规模印出**盈亏节数** `k* = floor(N×D / (D + N×E))`（`N` 节数、`D` 取 `file_meta.size_bytes`、`E` 单次调用除正文外的固定开销 1500 字节；结果下界为 1），并写明超过该节数后整读比逐节读更省。判定顺序：无结构（`structure_level=none`）只说直读是唯一选项 → 无标题（`paragraphs`）以 chunk 为单位给同一判据 → `k* < 8` 建议用内置读取器（目录已分页时改说「各节很小」，不再说「别翻页」）→ 其余给定位型指引（search 先行、目录行下钻）。成本判据只在首窗发；续读窗只留续读提示，到末窗为空串。

### 3.3 `smart_read_section`

| 参数 | 规则 |
| :--- | :--- |
| `path`、`doc_version` | 均必填。`doc_version` 传上一响应的真实戳，或完整字符串 `"unverified"` 以跳过比对并读当前文件。响应回带真实戳。缺失、空串和 `null` 仍拒绝 |
| `heading` / `section_line` | 至少给一个；提供 `heading` 时须为 1–2500 Unicode 码位。更长的源标题请抄目录截断显示形态或改用 `section_line`；同时给时标题用于定位、行号用于校验 |
| `depth` | 可省，0–6，默认 0；1/2/… 展开对应层数的子节，受总预算约束 |
| `content_offset` | 可省，默认 0；使用上次响应的 `next_content_offset` 续读，单位是 content 字符串的 UTF-16 码元偏移 |
| `start_from_line` | 可省；从该源行所在段落起点开始交付，节首之前的内容不交付 |

- 提供 `heading` 时须非空且最多 2500 Unicode 码位；2501 起是用法错误（`-32602`），不是 in-band 查无。错误会指引更长的源标题改用目录截断显示形态或 `section_line`。
- `heading` 依次尝试：整行照抄、只抄标题文字、截断标题前缀；前三级全落空后才剥 outline 自印的 `[tags]`、`{起-止 子节数 规模}` 尾注与同名节显示序号 ` (n)`，再重跑前三级。真标题与尾注格式相撞时先原样匹配；多解用 `section_line` 严格就近消歧，消不了就回候选，不猜。抄 ` (n)` 回来时按出现次序唯一定位（`Tool: read (2)` = 第 2 个同名节）。
- 同戳而坐标不一致时照读当前定位并 notices 报新范围；查无回 in-band `error` 和可抄坐标。`section_line` 落在首标题前散行区时直读该区域整体原文，`section_path` 为 null。
- `content_offset` 与 `start_from_line` 同给时前者优先。`start_from_line` 落进子节时 notices 给子节凭据，落出本节时业务失败；从节中开始时 notices 明确节首之前未交付。
- `truncated=true` 时必有 `next_content_offset`；到末尾后游标为 null，继续从末尾请求不会伪造剩余内容。
- 主要 payload：`content`、`content_bytes`（本次实际交付）、`direct_bytes`（本节自身直接内容全量，depth=0 的读取对象）、`subtree_bytes`（含全部后代的全量子树）、`line_range`、`section_path`、`children`、`breadcrumb`。`children[].omitted=true` 表示该子节内容本次未交付或未完整交付，不表示子节不存在。
- `children` 是按文档序排列的确定性前缀，`JSON.stringify(children)` 的条数、Unicode 码元与 UTF-8 字节分别封顶 50、12000、36000，先到先停。`children_total` 与 `children_truncated` 恒定回带；截短时 `children_outline_from_line` 等于父节起始行，并给可照抄的 `smart_read_outline` hint，经既有分页找全直接子节，否则该行为 null。文头零散行依次回 `[]`、0、false、null。正文 `truncated` / `remaining_bytes` / `next_content_offset` 仍只描述 content；两类截断同时发生时，两类续读 hint 都保留。
- `paragraph_map` **仅当**本节正文被截断**且无真子节**（平铺节）时出现；有子节的节靠 `children` 导航、文头零散行恒不带。结构为 `{ total_paragraphs, sampled, paragraphs: [{ start_line, size_bytes, clue }] }`：`total_paragraphs` 是本节自身超过最小规模阈值的段落总数；最多给 20 条——超出时按文档序均匀采样并保首尾，`sampled` 如实报实际条数。每个 `clue`（≤20 码位，超限按词边界截断并带可见 `…（省 N 字）` 标记）都是从该段原文逐字摘出的片段，按优先级取第一个：加粗短语、链接锚文本、首句、该段高频词——它**不是摘要**、仅供定位，判断段落内容以正文为准。菜单自身封顶 2048 UTF-8 字节（超限降采样至达标），并计入 40KB 整响应闸；把 `start_line` 抄进 `start_from_line` 即可跳段。
- `breadcrumb.parent/prev/next` 都是 `{line, upto, title}`：`line` 可抄给 `section_line`，`upto` 只供导航、不是入参，`title` 是不带 ATX 井号的纯标题；`siblings_total` 是同级总数。
- 标题截断分两把尺：outline/search 锚点标题为 2000 码位；section 的 `children[].title`、breadcrumb 标题和 `section_path` 各组件为 200 码位，`section_path` 整链另有 2000 码位上限。截断带英文可见后缀，实际发生时 notices 说明。**`section_id` 已于 2026-11-27 从 wire 移除**——内部索引仍保留它，但任何响应都不再回带；需要这样的标识可自行由目录里的标题路径拼出。

### 3.4 `smart_read_search`

| 参数 | 规则 |
| :--- | :--- |
| `path`、`query` | 均必填；query 为 1–1000 Unicode 码位，默认大小写不敏感 |
| `limit` | 可省，默认 20、上限 100（超出按 100 钳制） |
| `context` | 可省，默认 0，每条命中前后各 N 行，上限 50 |
| `case_sensitive` | 可省布尔，默认 `false`；为 `true` 时查询词须与命中行大小写完全一致才算命中，且关闭英文拼写变体 fuzzy 兜底层 |
| `rank` | 可省，`"bm25"`（默认）或 `"structure"`；`structure` 在 term 模式加结构奖励、正则模式按节深度排序。非法值被拒 |

- **查询语法（2026-11-18）**——不新增参数，语法就写在 `query` 里；不含这些符号的查询**逐字节**与今天一致：
  - `-词` **排除**：命中行含该词即丢弃。
  - `+词` **必需**：该行必须含此词；当所有词都带 `+`，只回含全部词的行（等价全含的 `exact`，治高频词的 partial 洪水）。
  - `title:词` / `body:词` / `tag:词` **字段限定**：该词只在对应区域的行里匹配。行的区域是固定的：frontmatter 块内的行是 `tag`，可锚定标题的起始行是 `title`，其余是 `body`。可组合成 `-title:词` / `+body:词`。
  - 要字面 `-`、`+`、`:` 用反斜杠转义（`\-`、`\+`、`\:`），或用双引号把整个 token 包起来（引号内不解析任何 sigil）。引号内仍按现有切词处理，**不做短语相邻匹配**。`http://x` 是普通词，不按 `http:` 字段处理。
  - 非法语法（`+`/`-`/`field:` 后为空、全部词都被排除）返回 `-32602` 教学消息。
- **正则模式（`/pattern/flags`）**——整条 query 去空白后形如 `/…/flags` 时切换到 JS `RegExp`（零新增依赖；flags 子集 `i m s u`，`g`/`y` 忽略），对**每行原文单独** test（不跨行）。护栏是**尽力而为的静态检查**，命中即返回 `-32602`：pattern 长度 ≤ 200 码点、空 pattern、嵌套量词形态（如 `(a+)+`、`((a+))+`，量词检测沿嵌套分组向父组传播）、量化交替（如 `(a|aa)+`、`(a|b|ab)+c`）、编译失败。**这些护栏不保证拦住所有灾难性回溯写法**。JS 正则回溯不可中断，极端 pattern 在超长行上仍可能慢；请把 pattern 当半可信输入，**不要传入不可信 pattern**——这是本地单用户、只会伤到自己进程的风险。不需要正则时优先用普通查询。
- **`rank`** 默认 `"bm25"`，与今天排序逐字节一致。`"structure"`（opt-in）在 term 模式加结构奖励——标题行与 tag 行命中排前，层级越浅奖励越大（`titleBonus / 节深度`）；正则模式按节深度浅→深、再按行号排序。它只改排序，不改哪些行算命中。
- 搜索范围只有 `path` 指定的一份文档。BM25 主层有命中即返回；全文档零命中才走英文拼写变体 fuzzy 兜底，CJK 不做模糊扩展，主层与兜底层不混合。支持关键词或自然语言查询，但不提供同义改写或向量语义召回。
- `case_sensitive`（2026-11-16）默认 `false`，与今天的不区分大小写行为逐字节一致。为 `true` 时查询词与命中行按原样大小写比对：一个词须以相同大小写出现在行内才算命中，多词仍沿用 exact/partial，且关闭 fuzzy 兜底层（零命中返回空清单加建议，不返回拼写变体）。CJK 无大小写，两种模式结果一致。它不改 `context`、`limit`、命中行聚焦、40 KB 预算，也不改 `total_hits`/`shown_hits` 口径。
- `total_hits` 是全文档真实命中数，`shown_hits` 是本次交付数；条数与整次响应 40 KB 双闸先到先停。`truncated=true` 时 notices 区分是 limit/条数还是字节预算导致，不把“调大 limit”当作所有截断的通用建议。
- 命中行格式为 `line method: text`。`exact` 表示该行含全部查询词，可用于确定性存在核对；`partial` 只含部分查询词；`fuzzy` 是英文拼写变体。存在非 exact 命中时 notices 解释三档，全 exact 不重复附加。
- 长行围绕命中点聚焦，省略文本用 `…`，`…[+N matches]…` 表示该缺口还省略了 N 次命中；完整原文转 section 读取。`context_delivered` 恒定回带请求值、实际交付上下文行数和是否被预算裁减。
- 命中行号可直接给 `section_line`；首标题前散行也能命中和下钻。无章节归属的命中前会印一行区域标签（`[frontmatter]` / `[preamble]`，同区连续命中只印一次、区域切换再印；命中行本身仍保持 `行号 方式: 原文` 格式一字不改）。空命中是成功的空清单，不是错误。

### 3.5 拒绝与降级路径

- 非 Markdown 扩展名、二进制魔数、超文件大小、白名单越界、文件不存在或不可访问，都走业务失败响应；未读到文件时 `structure_level: "none"`。
- 无标题不等于失败：能解析但无章节树时按段落分组，回 `paragraphs` 与 `structure_level_reason`；空文件回 `none` 和 `Empty file; no readable content`。
- 配置文件 JSON/字段类型无法解读时白名单 fail-closed；便利配置字段写错只回退默认并给 stderr 提醒，不改变读取契约。

---

## 四、限制与开关

**硬限制**（不是配置项，是 v1 的设计边界）

- 只收 `.md` / `.markdown`；二进制、PDF、ZIP 伪装成 `.md` 都会被魔数嗅探拦下。
- 单文件 ≤ **2 MiB**（判定用 `stat` 的字节数，超限**不把文件读进内存**即拒）。
- 零网络、零外部存储：解析缓存都在进程内存，重启即清空；**无会话概念**，全面无状态。

**默认行为里几个会被问到的数**（真源在 `src/config.ts`，这里只说职责，取值去读它）

| 行为 | 受什么管 |
| :--- | :--- |
| 一窗目录给多少 | 双闸先到先停：**整次响应 ≤ 40 KB** + **目录 ≤ 2000 物理行** |
| 多大的目录开始只给骨架 | 条目数越过 80 → 默认只铺开前 2 层；会在 section 截短子节清单的父节，其全部直接子节例外保留，逐父节判断 |
| 一次 section 列多少直接子节 | 文档序前缀，**≤50 条**、**≤12000 码元**且 **≤36000 UTF-8 字节**，先到先停；截短后经 outline 恢复 |
| 一节正文多少后截断续读 | **18000 UTF-8 字节或 6000 码元**，先撞先停；`depth` 展开总 **48000 字节或 16000 码元**（仍受 40 KB 整响应闸约束） |
| 一次搜索给多少命中 | **默认 20 条、上限 100 条**与**整次响应 ≤ 40 KB** 双闸先到先停；前后文 `context` 上限 50 |
| 缓存活多久 | 解析缓存 5 分钟 TTL + 64 MiB 字节闸；无会话概念，缓存是进程里唯一的共享态 |

**用户配置文件：`~/.smartread/config.json`**（安全边界 + 便利开关，用文件不用环境变量）

```json
{ "allowedDirs": ["/path/to/docs", "/path/to/projects"], "maxFileSizeBytes": 524288, "telemetry": { "enabled": true }, "outlineFirstLineEnabled": true, "outlineFirstLineChars": 40, "tagTokenizer": "icu", "encodingDetector": "off" }
```

- **没有这个文件 = 全放行**（个人使用零摩擦）。
- 有文件但读不出来（JSON 语法错、字段类型错）= **拒绝一切读取并说明原因**：白名单是你显式划的边界，静默失效比报错危险。
- 比对前先 `realpath` 解析，符号链接逃不出去；Windows 下大小写与正反斜杠已归一。
- `allowedDirs` 里 `~` 可指主目录：`~/docs`、`~\docs`、`~` 本身都会展开；`~user`、`$HOME`、`%USERPROFILE%` 不展开也不报错（请写绝对路径）。展开只是写法便利、不圈禁在主目录内——`~/../etc` 与直接写绝对路径等价（配置文件本身就是信任根）。
- 便利字段（`telemetry` / `structureQuality` / `outlineFirstLineEnabled` / `outlineFirstLineChars` / `tagTokenizer` / `encodingDetector`）解读失败只回退默认，不牵连读取，但启动时会在 stderr 逐条点名是哪个字段写错了。`telemetry`、`structureQuality` 必须写成 `{ "enabled": true }` 这种对象形态，写成 `"telemetry": true` 会被忽略（会收到提醒）。
- `tagTokenizer`（大纲 tags 的切词策略，默认 `icu`）：`icu` 用 Node 内置的 `Intl.Segmenter`，零依赖零数据文件；`jieba` 会探测本机安装的 `@node-rs/jieba`（本工具不自带，需你在自己的项目里装），没装到则回退 `icu` 并在启动时点名；`auto` 有则用、无则静默回退 `icu`。
- `encodingDetector`（可选旧编码探测，默认 `off`）：`off` 从不加载探测器，非 UTF-8 文件回退按 GB18030 解码；`chardet` 会探测本机安装的 `chardet`（本工具不自带，需你在自己的项目里装），没装到则回退 GB18030 并在启动时点名；`auto` 有则用、无则静默回退 GB18030。
- 遥测开了之后日志落在 **`~/.smartread/metrics/YYYYMMDD.jsonl`**（按日切分，只记元数据、永不记文档内容，写失败静默）。回读出周级轨迹报告：`npm run analyze:metrics [天数=7]`。

**编码支持（2026-11-16）**

读取时按固定顺序把字节解成文本，零依赖：

- **先嗅 BOM**：`EF BB BF` → UTF-8（剥 BOM）；`FF FE` → UTF-16LE（剥 BOM）；`FE FF` → UTF-16BE（剥 BOM）。BOM 嗅探先于二进制嗅探，所以 UTF-16 文件不会再因含 NUL 字节被误判成二进制。
- **无 BOM**：严格 UTF-8 解码。合法 UTF-8（有无 BOM）结果与过去逐字节一致，不加 notice。
- **不是合法 UTF-8**：默认按 **GB18030** 解码（GBK 超集，覆盖简体中文 Windows 常见文件）。每个非 UTF-8 解码都会加一条英文 notice 说明所用编码。
- **可选旧编码探测**：Big5 / Shift-JIS 等旧编码，装上可选的 `chardet` 包（本工具不自带、不进依赖）并把 `"encodingDetector"` 设为 `"auto"`（或 `"chardet"`）。只有编码落在已知集合且置信度 ≥ 0.6 才采信，否则回退 GB18030。探测不可用时，notice 会提示安装 `chardet` 并把 `encodingDetector` 设为 `auto`。
- **既非 UTF-8 也非 GB18030**：业务失败，绝不返回乱码。
- **UTF-32 明确拒读**：以 UTF-32 BOM（`FF FE 00 00` LE 或 `00 00 FE FF` BE）开头的文件按不支持的编码拒读——只支持 UTF-8/UTF-16，请另存为 UTF-8。

三个工具（`outline` / `section` / `search`）带同一份按文档的编码 notice；走现有 `notices` 通道。此外 `smart_read_outline` 把解码实际采用的编码作为稳定机器可读字段放进 `payload.file_meta.encoding`（恒定出现、小写，UTF-8 文件为 `utf-8`）；`section`/`search` 的 payload 不加该字段。

**开关：正文首行进不进目录（默认关）**

打开后，叶子节会在目录行之后**另起一行**给出该节正文的第一句话（前 40 字，超出加省略号），行末那个单独的数字是**这句话自己所在的行号**：

```
### 1.1 要解决的问题 {11-22 0 366}
- 主流 Agent（Claude Code、Cursor、Open Interpr… {13}
```

- 有子节的节不给（那类节的首行往往就是第一个子节的标题，重复且没用）；**降级文档的段落组会给**——那种目录里这是唯一线索。
- 它对大目录的影响取决于**骨架可见层里有没有叶子**：追加与否只看该节是不是叶子（`children_count === 0`），与目录是否折叠无关——折叠成骨架的目录只要可见层有叶子就照样追加。语料 structured / wide 实测零影响只是巧合条件（可见两层恰好全是父节），不是机制保证；中小文档和降级散文会变（本仓 PRD 30 行 → 54 行）。
- 为什么要留这么个东西：它是个**待验证的假设**——同一份文档带/不带每节开头那句话，哪种更容易让读的人选对该去的节。评测台会拿它当自变量。
- 现在怎么打开：在 `~/.smartread/config.json` 里加 `"outlineFirstLineEnabled": true`（便利字段，写错了只回退默认、不影响读取）。截断长度用 `"outlineFirstLineChars": 60` 调（默认 40）。

**开关：结构质量评分（实验性，默认关）**

目录响应里的 `structure_quality` 字段（四项文本统计指标加权总分 + 采样建议）**默认不返回**。它当前是实验性旁路观察：语言不变性验证（同内容中英直译对照）实证四项指标对中文与中英混排文档被系统性压低，口径重校准完成前不作为任何行为依据（评分不再触发目录折叠，折叠只看目录规模）。需要观察时可显式开启：在 `~/.smartread/config.json` 里加 `"structureQuality": { "enabled": true }`（便利字段，写错只回退默认、不影响读取）。

评分器本身**不会被删除**——这是实验性开关，不是功能移除；口径校准方向明确（消除对 CJK 的系统性压低），修好后即可默认打开。

---

## 五、v1 不做的事

- **语义检索（同义改写召回）**：v1 以 BM25 主层、CJK bigram/单字索引与英文编辑距离兜底先行。编辑距离只兜英文拼写变体，兜不了"认证"→"登录"这类同义改写——这类召回留到 v2，且届时须有评测数据支撑才做。
- **本地语义模型**：不做。包体、三平台 CI、首搜延迟、阻塞四项代价留给 v2 再付。
- **多格式**：只收 Markdown。二进制、PDF、ZIP 即使改名成 `.md` 也会被魔数嗅探拦下。
- **写回 / 编辑**：只读。所有写入、编辑能力都交给原生工具。

---

## 六、想深挖"为什么这么设计"

设计取舍与决策过程全在仓内文档（**未随 npm 包发布**——`files` 只发 `dist` 与 README，`LICENSE` 由 npm 无条件带上；请看源码仓）：

- `docs/tech/DECISIONS.md` — **裁定总账**：每条裁定的主题、方案出处、落地记录与现行状态（哪些被改判过）
- `docs/tech/内部审查索引.md` — **内部审查索引**：文档里出现的每一处「内部审查『…』」在这里都能查到主题与落点
- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` — 接口契约与验收标准（§3 契约、§4 降级与缓存行为、§5 AC、第六部分"我们发誓不做的事"）
- `docs/design/` — 各里程碑的设计裁定（token 经济与结构保真、章节定位改判、响应包装契约拆分等）
- `docs/tech/impl/` — 每批实现裁定、校准值与踩坑（易腐数值只写在这里，且带测量日）
- `docs/tech/` — 竞品调研与「与通用工具的边界」分析
- `AGENTS.md` — 协作硬约束（含"章节定位照抄目录那一行、严禁数组下标"那条红线）

**开发**：`npm run check`（默认档，脏区/依赖/lint 对基线/重复代码/格式/类型/全量测试 + 守卫确定性检查项）、`check:fast`（秒级五项：四项 CORE + 定向格式）、`check:full`（加构建、knip、完整守卫）。提交前不必手跑——`.husky/pre-commit` 跑的就是默认档，红的提交不出去。度量台：`npm run bench:gen && npm run bench:perf`，断言侧 `npm run check:perf`。

---

## 七、许可证

MIT，见 `LICENSE`。选它的理由：与依赖栈一致——`unified` / `remark-*` / `zod` 全是 MIT，生态传播优先。
