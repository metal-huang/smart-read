# SmartRead MCP

给 Agent 用的**长文档阅读工具**：不一次把整篇 Markdown 塞进上下文，而是先给目录、再按你点的那一节给正文。方向与 RAG 相反——不在写入时切好块存进库，而是**读取时按文档结构现切**，所以没有任何向量库、没有网络调用、没有落盘缓存（解析缓存只在内存里）。分发出去的也只有一个文件：依赖全部打进产物、零运行时依赖，装它不会在你机器上展开一棵依赖树。

值不值，看一个真实对照（2026-10-05 重测，HEAD `493a0f2` 干净工作树，经 `handleOutline` 现跑，两侧同一把折算尺）：本仓那份 PRD 全文 **79,558 字节 / 约 35,964 token**；第一次调用的整个响应——30 行目录加上元信息与提示——只有 **约 1,768 token**，约 1/20。之后每轮只为你点的那一节正文付费。

```
smart_read_outline ──目录（一行一节）──▶ 你挑一行
        ▲                                      │
        │                        把那一行照抄回来：标题 + 尾注 {起-止}
   续读游标（也是行号）                            ▼
                                   smart_read_section ──▶ 只有那一节的正文
```

> **下钻只需照抄目录那一行**（裁定 24，2026-09-25 落地）：`heading`（那一行的标题文本）+ `section_line`（同一行尾注 `{起-止}` 的起始行，2026-10-06 裁定 32 §6.1 由 `line` 改名），**标题与行号至少给一个**；再带上响应回带的 `doc_version` 版本戳（2026-10-02 裁定 30 起必填，照抄回传即是并发校验）。`upto` 入参已删（裁定 32 §6.2，结束行照常印在尾注与面包屑里供导航，但不是入参）。同一戳内坐标对不上时不拒读，而是在 `notices` 里告诉你它现在在哪几行；**戳与当前版本不符时本次调用直接失败**（裁定 32 §7），请重取目录拿新戳。理由与三态细则见 [DESIGN 定位定位凭据改判](docs/design/20260925_DESIGN_章节定位把手改判.md)。

---

## 一、接上它（三分钟）

**Node ≥ 20。** 三种接法，选一种。

**Claude Code（一条命令）**

```bash
npm install && npm run build
claude mcp add smartread --scope user -- node "<repo>/dist/index.js"
```

`<repo>` 换成你克隆下来的仓库绝对路径（Windows 例：`C:/path/to/smart-read-markdown-mcp`，macOS/Linux 例：`/path/to/smart-read-markdown-mcp`）。

会话里 `/mcp` 应看到 `smartread` connected 与三个工具；没看到就重启一次客户端。

**通用 MCP 配置（`.mcp.json` / Claude Desktop 等同形）**

```json
{
  "mcpServers": {
    "smartread": {
      "command": "node",
      "args": ["<repo>/dist/index.js"]
    }
  }
}
```

**只在本仓里试**：`npm run dev` 起 stdio 进程，或直接用 `npx tsx` 调 handler（见 `bench/measure-perf.ts` 的用法）。

⚠ 两个容易踩的：路径**优先绝对**——相对路径会锚到客户端声明的项目根（roots），客户端不支持 roots 时按服务端工作目录解析并在 notices 里声明（2026-10-01 裁定 29）；改过 `src/` 之后**必须 `npm run build`**——它跑的是 `dist/index.js`，提交前钩子不会替你构建。

---

## 二、一次真实调用长什么样

下面 outline 与 search 两段是 2026-09-26 批 B（search 实装 + 大纲 tags）落地后从当前 `src` 现跑捕获的真实响应（只删长了正文与后续条目）；降级与拒读两段仍是 2026-09-24 走编译产物 `dist/index.js` 的 stdio 抓取，那几处契约未被触及，但**数字与 `doc_version` 会随文件内容变化**，照抄前请自己跑一遍。

**1）第一次调用必先给目录：**`smart_read_outline({ path: "docs/prd/....md" })`

```jsonc
{
  "doc_version": "0cf1b7351f09",           // 版本戳，响应回带；下钻时必带（照抄回传即是并发校验，裁定 30）
  "structure_level": "full",   // 结构提取程度：full=章节树可用 / paragraphs=无标题结构按段落分组 / none=没有任何结构
  "token_estimate": 1551,                  // 仅"这次响应多大"的估算，不是计费数字
  "payload": {
    "file_meta": { "size_bytes": 62345, "total_tokens_estimate": 28219 },
    "structure": {
      "total_sections": 30, "max_depth": 3,
      "truncated": false, "next_outline_from_line": null, "remaining_entries": 0,
      "presentation": { "form": "tree", "folded_below_level": null, "encoding": "markdown" },
      "outline": "# PRD：SmartRead MCP —— 面向 Agent 的结构感知渐进式文档阅读工具 {1-410 8 28200} [裁定, v1, 标题, 大纲, 行号]\n## 第一部分：背景与动机 {9-81 5 3200} [部分, 动机, 背景]\n### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]"
    },
    "structure_quality": { "score": 0.47, "strategy_hint": "结构中等，建议下钻与 smart_read_search 结合",
      "metrics": { "heading_density": 1.24, "avg_paragraph_tokens": 867, "lexical_cohesion": 0.111, "top_term_dispersion": 0.53 } }
  },
  "next_actions_hint": [
    "smart_read_section(section_line=1, depth=0, path=\"<文档路径>\", doc_version=\"0cf1b7351f09\")",   // 起始行来自目录第一行的尾注，path 与 doc_version 必填（裁定 28/30），照抄即用
    "smart_read_search(query='<关键词或问题>', path=\"<文档路径>\")"   // 在文档内定位关键词，见第 3 步
  ]
}
```

**目录行怎么读**（这是本工具唯一需要你学会的语法，一行一节）：

```
### 1.1 要解决的问题 {11-22 0 366} [问题, 范式, 读取, 全文, 三种]
└── 标题原文，逐字等于源文件那一行 ──┘└起-止 ┘ │ │    └ 该节子树规模（UTF-8 字节数，≥1000 缩写成 k）
                                            │ └ 子节数：0 = 叶子；>0 = 还有更深的没展开
                                            └ 起始行 = 下钻入口（这一行的标题文本同样是入口）
尾注后的 [..] = 该节的补充线索词 tags：top 5、词频降序、每个 ≤20 字符，只含正文里超出标题的词
（用 tags 判断这节额外讲了什么、要不要下钻；某节 tags 为空说明该节内容基本被标题覆盖，就不印）
```

- 标题**不美化**：闭合井号 `## 标题 ##`、多余空格、行内标记一律原样保留，setext 标题（下面压 `====` 那种）就没有井号——因为"这一行逐字等于源文件那一行"比好看值钱。唯一的例外是**超长标题**：超过 2000 字符只留前 2000，并加 `...(超 2000 字符已截)`。
- 层级看井号，我们**不按深度补写**；`{}` 从**行尾往前**剥，所以标题里自己写成一串 `{5-24 4 2629}` 也能完整还原。

**2）取那一节的正文：**`smart_read_section({ path: "docs/prd/....md", section_line: 11, doc_version: "<第 1 步回带的戳>" })`——或者只把标题抄回来 `smart_read_section({ path: "docs/prd/....md", heading: "### 1.1 要解决的问题", doc_version: "..." })`，标题与行号至少给一个，两个都给时以标题定位、行号当核对。**要从这里学两句**：目录那一行里不含文档坐标，所以 **`path` 必填**（2026-09-28 裁定 28）——它就是这次读哪份文档的锚；**`doc_version` 同必填**（2026-10-02 裁定 30）——它就是"你手里坐标取自哪个版本"的戳，outline/search 响应回带，照抄即可。戳对不上时本次调用直接失败（裁定 32 §7），请重取目录拿当前版本的戳重试。

返回 `content`（含标题行原文）、`section_id`、`line_range`、`breadcrumb`（父/前/后 + 同级总数）、`children`。正文超过单节预算（`sectionByteBudget`，默认 6000 字节）就切在段落边界并给 `next_content_offset`，回传即续读——**绝不会截了就算**。

文件在你取完目录后被改过？这一节照样给你，只是在 `notices` 里明说：

```
你给的坐标（第 4 行、结束行 6）与当前版本不符：《1.1 要解决的问题》现在在 7-9 行，已按新坐标返回
```

要不要重取整份大纲由你判断——多数时候不必，因为你要读的那一节已经到手了。同名节有两处且你只给了标题，则不猜，回候选清单让你补行号。

**3）在文档里定位一个词：**`smart_read_search({ path: "docs/prd/....md", query: "反向 RAG", limit: 3 })`——search 的职责是**定位**不是阅读：返回 grep 式命中清单，一行一条 `行号 方式: 原文`、按相关度降序，所属节变化处印一行锚点（`## 标题 {起-止}`）。真实响应（2026-09-26 同一份 PRD 现跑）：

```jsonc
{
  "structure_level": "full",   // 结构提取程度：full=章节树可用 / paragraphs=无标题结构按段落分组 / none=没有任何结构
  "token_estimate": 229,
  "payload": {
    "query": "反向 RAG",
    "total_hits": 8, "shown_hits": 3, "truncated": true,   // limit=3 之外的 5 条不印，总数如实报
    "results": "### 1.2 产品定位：反向 RAG {23-41}\n23 bm25: ### 1.2 产品定位：反向 RAG\n25 bm25: RAG 与 SmartRead 是同一问题的两种相反时序——...\n27 bm25: - **RAG 在写入时切**：..."
  },
  "next_actions_hint": ["smart_read_section(section_line=23, path=\"<文档路径>\", doc_version=\"0cf1b7351f09\")", "smart_read_search(query='<关键词或问题>', path=\"<文档路径>\")"],
  "notices": ["命中 8 条，只显示前 3 条：调高 limit 可看更多，或收紧查询缩小范围"]
}
```

词法三层：先 BM25（中文按 bigram 切），全文档零命中再用编辑距离兜底（**仅英文拼写变体**——中文的编辑距离邻域是"另一个词"不是变体，CJK 词零命中就如实给空），命中行的 `方式` 列标 `bm25`/`fuzzy`、两层不混合。命中行号本身就是定位凭据——`smart_read_section(path, section_line=23)` 一次调用拿回那节正文与全局位置（面包屑、行区间）。默认只给命中行，要看前后文传 `context=N`（每条前后各 N 行，上限 50）；`limit` 上限 100、只往下调，与整次响应 40 KB 双闸先到先停。查无命中给空清单加换词建议，不报错；首标题前的散行（含 frontmatter 信息区）不印锚点，但命中行号照样能下钻——section 直接返回该区域整体原文（它不是章节，`section_id` 为 null）。

**4）没有结构的文档也照样给地图**（`structure_level` 换成 `paragraphs`，原因写在 `structure_level_reason`）：

```jsonc
{ "structure_level": "paragraphs", "structure_level_reason": "未检测到标题结构，已按段落分组",
  "payload": { "structure": { "outline": "（段落组 1） {1-9 0 381}\n..." } } }   // 节选：响应包装其余字段与上方完整示例同形
```

**5）不该读的文件，它明确拒绝且不发内容**（`payload: null`，走业务响应包装，协议层不报错）：

```jsonc
{ "structure_level": "none",                                    // 没读到文件 ⇒ 没有提取出任何结构（真话）
  "error": "v1 仅支持 Markdown（.md / .markdown），当前扩展名 .json：...。请转换为 .md 或改用原生 Read/Grep 工具" }
```

**看失败响应只认 `error` 有没有**（2026-10-06 裁定 32）：`structure_level` 只说"提取出多少结构"，与成败无关——查无一份结构完好的文档会回 `structure_level: "full"` + `error`，别把前者读成"这份文档没结构"（那正是旧口径硬填 `plain_text` 的害处）。

---

## 三、三工具契约速查

| 工具 | 必填 | 可选 | 干什么 |
| :--- | :--- | :--- | :--- |
| `smart_read_outline` | `path`（续读时 + `doc_version`） | `outline_from_line`、`doc_version` | 打开/刷新文档，给目录、元信息、结构质量建议。**任何文件的第一次调用都走它。** |
| `smart_read_section` | `path`、`doc_version`；`heading` 与 `section_line` 至少一个 | `depth`、`content_offset`、`start_from_line` | 取那一节；`depth=1/2` 连子节一起给（3-6 同理继续递归展开更深子节，受 16000 字节总预算约束——2026-10-08 E1 起预算按字节计）；节太长可带 `start_from_line` 从节内某行所在段落起读。同戳内坐标对不上时照读并在 `notices` 报新坐标；戳不符则本次调用失败 |
| `smart_read_search` | `path`、`query`（≤1000 码位） | `limit`、`context` | 文档内定位关键词：BM25 + CJK bigram + 编辑距离兜底（仅英文拼写变体），grep 式命中清单按相关度降序、带章节锚点；命中行号可直接 `section(path, section_line=..., doc_version=...)` 下钻（path 与戳照抄本次调用即可，见上方"学两句"）；粗看语境用 `context=N`（≤50），不够看转 section 精读。搜索范围就是 `path` 指定的这一份 |

三条一定要记住的语义：

1. **定位凭据是目录那一行，版本靠戳说话。** 抄标题或抄尾注里的起始行号（至少给一个）就能读；`doc_version` 是响应回带的版本戳，照抄回传即是并发校验（裁定 30 起 section 必填）。行号是源文件里真实印出来、你也能拿去 Grep 的坐标，不是数组下标。同一戳内你抄错了坐标，我们照读你要的那一节并把新坐标写进 `notices`——**绝不静默给错内容**；戳与当前版本不符则本次调用直接失败，请重取目录拿新戳（裁定 32 §7 删除了软照读：拿过期坐标读新文件本就不该允许）。
2. **`structure_level` 不是闸门。** `full` 还是 `paragraphs` 只改变默认呈现，`content_offset` 与行号下钻在任何档位下都能用，不会因为"这文档烂"就把你锁死。它也**不代表这次调用成功了**——成败看 `error` 有没有。
3. **业务失败全在响应体里**（`error` + `structure_level` + `payload: null`），只有用法错误（缺必填、参数非法、传了不认识的参数）才会在协议层被拒。失败响应的 `structure_level` 照实填：读到过文档就填它的真实档位（查无 ⇒ `full`），没读到文件才填 `none`。

---

## 四、限制与开关

**硬限制**（不是配置项，是 v1 的设计边界）

- 只收 `.md` / `.markdown`；二进制、PDF、ZIP 伪装成 `.md` 都会被魔数嗅探拦下。
- 单文件 ≤ **2 MiB**（判定用 `stat` 的字节数，超限**不把文件读进内存**即拒）。
- 零网络、零外部存储：解析缓存都在进程内存，重启即清空（2026-10-02 裁定 31 起无会话层，全面无状态）。

**默认行为里几个会被问到的数**（真源在 `src/config.ts`，这里只说职责，取值去读它）

| 行为 | 受什么管 |
| :--- | :--- |
| 一窗目录给多少 | 双闸先到先停：**整次响应 ≤ 40 KB** + **目录 ≤ 2000 物理行** |
| 多大的目录开始只给骨架 | 条目数越过 80 → 默认只铺开前 2 层（深层以"子节数"表意，用 `depth=1` 展开） |
| 一节正文多少 token 后截断续读 | 3000；`depth` 展开总预算 8000 |
| 一次搜索给多少命中 | **≤ 100 条**（`limit` 只往下调）与**整次响应 ≤ 40 KB** 双闸先到先停；前后文 `context` 上限 50 |
| 缓存活多久 | 解析缓存 5 分钟 TTL + 64 MiB 字节闸（2026-10-02 裁定 31 起无会话概念，缓存是进程里唯一的共享态） |

**用户配置文件：`~/.smartread/config.json`**（安全边界 + 便利开关，用文件不用环境变量）

```json
{ "allowedDirs": ["/path/to/docs", "/path/to/projects"], "maxFileSizeBytes": 524288, "telemetry": { "enabled": true }, "outlineFirstLineEnabled": true, "outlineFirstLineChars": 40, "tagTokenizer": "icu" }
```

- **没有这个文件 = 全放行**（个人使用零摩擦）。
- 有文件但读不出来（JSON 语法错、字段类型错）= **拒绝一切读取并说明原因**：白名单是你显式划的边界，静默失效比报错危险。
- 比对前先 `realpath` 解析，符号链接逃不出去；Windows 下大小写与正反斜杠已归一。
- `allowedDirs` 里 `~` 可指主目录：`~/docs`、`~\docs`、`~` 本身都会展开；`~user`、`$HOME`、`%USERPROFILE%` 不展开也不报错（请写绝对路径）。展开只是写法便利、不圈禁在主目录内——`~/../etc` 与直接写绝对路径等价（配置文件本身就是信任根）。
- 便利字段（`telemetry` / `outlineFirstLineEnabled` / `outlineFirstLineChars` / `tagTokenizer`）解读失败只回退默认，不牵连读取，但启动时会在 stderr 逐条点名是哪个字段写错了。`telemetry` 必须写成 `{ "enabled": true }` 这种对象形态，写成 `"telemetry": true` 会被忽略（会收到提醒）。
- `tagTokenizer`（大纲 tags 的切词策略，默认 `icu`）：`icu` 用 Node 内置的 `Intl.Segmenter`，零依赖零数据文件；`jieba` 会探测本机安装的 `@node-rs/jieba`（本工具不自带，需你在自己的项目里装），没装到则回退 `icu` 并在启动时点名；`auto` 有则用、无则静默回退 `icu`。
- 遥测开了之后日志落在 **`~/.smartread/metrics/YYYYMMDD.jsonl`**（按日切分，只记元数据、永不记文档内容，写失败静默）。回读出周级轨迹报告：`npm run analyze:metrics [天数=7]`。

**开关：正文首行进不进目录（默认关）**

打开后，叶子节会在目录行之后**另起一行**给出该节正文的第一句话（前 40 字，超出加省略号），行末那个单独的数字是**这句话自己所在的行号**：

```
### 1.1 要解决的问题 {11-22 0 366}
- 主流 Agent（Claude Code、Cursor、Open Interpr… {13}
```

- 有子节的节不给（那类节的首行往往就是第一个子节的标题，重复且没用）；**降级文档的段落组会给**——那种目录里这是唯一线索。
- 它对大目录的影响取决于**骨架可见层里有没有叶子**：追加与否只看该节是不是叶子（`children_count === 0`），与目录是否折叠无关——折叠成骨架的目录只要可见层有叶子就照样追加。语料 structured / wide 实测零影响（2026-10-05，240→240 / 301→301 行）只是巧合条件（可见两层恰好全是父节），不是机制保证；中小文档和降级散文会变（本仓 PRD 30 行 → 54 行，2026-10-05 实测）。
- 为什么要留这么个东西：它是个**待验证的假设**——同一份文档带/不带每节开头那句话，哪种更容易让读的人选对该去的节。M4 的评测台会拿它当自变量（DESIGN §8.1）。
- 现在怎么打开：在 `~/.smartread/config.json` 里加 `"outlineFirstLineEnabled": true`（便利字段，写错了只回退默认、不影响读取）。截断长度用 `"outlineFirstLineChars": 60` 调（默认 40）。

---

## 五、还没交付的（别等，也别当 bug 报）

| 项 | 现状 |
| :--- | :--- |
| CI | 无 `.github`，去留并进门禁方案另行裁定 |
| 语义检索（同义改写召回） | 明确 v1 不做，v2 内置回归 |

想核对"到底做到哪了"：跑 `npm test` 与 `npm run check:perf` 看现状，别信任何文档里抄写的进度数字（包括本文件）。

---

## 六、想深挖"为什么这么设计"

设计取舍全在仓内文档（**未随 npm 包发布**——`files` 只发 `dist` 与 README，`LICENSE` 由 npm 无条件带上；请看源码仓）：

- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` — 接口契约与验收标准（§3 契约、§4 降级与缓存行为、§5 AC）
- `docs/design/20260921_DESIGN_token经济与结构保真修订.md` — M2.5 里程碑的裁定（§10 裁定表、§11 任务与待办）；M3/M4 的 search、tags、P4 已在其后落地，当前进度以 `git log` 为准
- `docs/design/20260914_DESIGN_M1骨架.md` — 技术选型与三条高风险点的方案
- `docs/tech/impl/` — 每批实现裁定、校准值与踩坑（易腐数值只写在这里，且带测量日）
- `AGENTS.md` — 协作硬约束（含"章节定位照抄目录那一行、严禁数组下标"那条红线）

**开发**：`npm run check`（默认档，脏区/依赖/lint 对基线/重复代码/格式/类型/全量测试 + 守卫确定性检查项）、`check:fast`（秒级五项：四项 CORE + 定向格式）、`check:full`（加构建、knip、完整守卫）。提交前不必手跑——`.husky/pre-commit` 跑的就是默认档，红的提交不出去。度量台：`npm run bench:gen && npm run bench:perf`，断言侧 `npm run check:perf`。

---

## 七、许可证

MIT，见 `LICENSE`。选它的理由（裁定 6，2026-09-21）：与依赖栈一致——`unified` / `remark-*` / `zod` 全是 MIT，生态传播优先。
