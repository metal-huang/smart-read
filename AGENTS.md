# AGENTS.md — 协作 Agent 工作约定

> 本文件是跨 Agent 协作的项目级硬约束。改动核心文件时同步本文件。冲突时以本文与 docs/ 为准。

## 1. 项目一句话

SmartRead（`smart-read`）是面向人、脚本与 Agent 的结构感知渐进式文档阅读工具（统一命令 `smart-read` 同时承接 CLI 与 `smart-read serve` MCP stdio 服务）。它是反向 RAG：读取时按文档结构现切，写入时零动作、零持久化。产品定义与验收标准见 [PRD](docs/prd/20260914_PRD_结构感知渐进式文档阅读.md)。

## 2. 技术硬约束（违反即设计违规）

**两个易混词**：「照读」指坐标对不上时，仍按文档当前实际范围读取。「直读」指行号落在文头零散行时，整段返回该区域原文。两者不是同一动作。

1. **工具集约定**（2026-09-21 裁定，2026-09-27 裁定 26 删除 status）

   只暴露三个阅读工具：`smart_read_outline`、`smart_read_section`、`smart_read_search`。不得增删工具。不得改用单工具 + action 枚举路由（见 PRD §2.3 原则 1）。

   **工具触发面与完整契约分层**（2026-10-14 裁定 33）：三份工具 description 以 WHEN / 优先于谁 / 何时不用为主，只保留最小下钻凭据，不退回完整 API 说明书。所有注入模型上下文的工具与参数 description、Server instructions、zod/protocolError 教学消息、运行时 hint/notices/error、结构原因与截断标记统一英文；代码注释、测试名、中文 stopwords、fixture 与文档正文不在英文化范围。参数级 description 承接填参契约，`docs/reference.md` / `docs/reference.zh-CN.md` §3 承接完整工具契约，运行时 notices 只解释本次实际发生的呈现与降级，不建立会话状态。工具 description 受 1500 UTF-16 码元与 1900 UTF-8 字节双闸；参数 description 只受 1900 UTF-8 字节闸，不另设 1500 码元闸；instructions 仍受 2048 字符帽（2026-11-13 起字节帽从 2048 收到 1900，instructions 不进这道字节闸）。触发力方案见 [DESIGN 工具描述触发力改造](docs/design/20261010_DESIGN_工具描述触发力改造.md)，落地记见 [IMPL 裁定33](docs/tech/impl/20261014_IMPL_裁定33工具描述触发力改造.md)。字节帽方案见 [DESIGN 工具与参数描述 1900 字节帽](docs/design/20261112_DESIGN_工具与参数描述1900字节帽.md)，落地记见 [IMPL 1900 字节帽](docs/tech/impl/20261113_IMPL_工具与参数描述1900字节帽.md)。

   **会话层整体退役，全面无状态化**（2026-10-02 裁定 31）。以下各项一并删除：

   - `session_id`：从入参、响应、遥测中删除。带旧参数调用走 zod strict -32602。
   - SessionManager：含 TTL、会话上限、单会话文档上限。
   - 会话级漂移检测，与「文件已被修改」notice。
   - 查无响应包装里的会话内文档清单。

   版本一致性由 `doc_version` 版本戳承担，见第 4 项。进程级解析缓存保留。会话层退役后，它是进程内唯一的共享状态。落地记见 [IMPL 裁定31](docs/tech/impl/20261002_IMPL_裁定31会话层退役.md)。

2. **零网络、零外部持久化**

   不引入向量库、网络 API 客户端、落盘缓存。进程态仅存内存。

   **v1 唯一例外是本地遥测**（裁定 13，已落地）。它的约束是：`telemetry.enabled` 默认 false。用户在配置文件里显式开启。只记元数据，永不记文档内容。写失败静默。它是旁路观察，不是功能依赖，关闭时行为不变。严禁把任何功能数据写进它。

   **配套 CLI 只读，不写任何文件**（2026-11-16 用户拍板，取代原 `-o`）。`smart-read` 只往 stdout 输出，诊断走 stderr；要存文件由调用方用 shell 重定向（`smart-read doc.md "Setup" > out.md`）。原 `-o` 已整体删除——CLI 由模型经 shell 调用，模型想写文件本来就能用 `>`，CLI 自己再开一个写文件入口只增加攻击面（曾可经硬链接静默覆盖源文档），换不来真正安全。MCP server 与 CLI 均不落盘，本条第 2 项既有的本地遥测例外不变。

   本地语义模型 v1 不做，v2 再内置（2026-09-21 裁定）。届时再补例外条款。

3. **严禁正则解析 Markdown 结构**。一律用 remark-parse + mdast。行号由 `node.position` 提供。

4. **章节定位照抄目录那一行，严禁数组下标**

   裁定沿革：

   - 2026-09-25 裁定 24 改判裁定 20，同日落地。
   - 2026-09-26 按四路对抗审查返修。
   - 2026-09-27 裁定 27 加第四级。
   - 2026-10-06 裁定 32 §6.1/§7 修订。

   本项分七个子条。

   **4.1 定位凭据**

   调用方手里的定位凭据，就是目录那一行自带的内容：标题文本，和尾注 `{起-止}` 里的行号。行号是源文件里真实印出的坐标。本项禁的是隐式序号，不是行号。frontmatter 不造成行号偏移。

   **4.2 入参清单**

   - `path`：**必填**（2026-09-28 裁定 28。焦点机制退役，同名节静默串台从根上消除。裁定 24 的「path 可省」条款作废）。目录那一行不含文档坐标，这个事实必须写进 section 的工具描述，否则 Agent 会白烧一轮。
   - `heading` 与 `section_line`：至少给一个即可定位。`heading` 可省；提供时须非空且最多 2500 Unicode 码位，超限走 zod → -32602，更长的源标题使用目录截断显示形态或 `section_line`（2026-11-11 DESIGN）。入参 `line` 于 2026-10-06 裁定 32 §6.1 改名为 `section_line`。
   - `doc_version`：必填，见 4.3。
   - `depth`、`content_offset`、`start_from_line`：均可省。
   - `upto`：**已删**。裁定 32 §6.2 判定它是结果上无影响的纯核对发报器。目录尾注与 breadcrumb 照常印结束行供导航，但照抄即用的 hint 一律不得印 `upto=`。

   `start_from_line`（2026-10-04 P4 新增）用于超长节中途入场。它的行为是：

   - 从落点行所在段落起点给内容。
   - 节首之前的部分不交付，并在 `notices` 里声明。
   - 落点在子节内：递子节的定位凭据。
   - 落点在本节之外：回失败响应。
   - 与 `content_offset` 同时给时，`content_offset` 胜。
   - 文头零散行直读走同一套落点判定。

   **4.3 `doc_version` 版本戳**

   `doc_version`（原 `document_id`，2026-10-02 裁定 30 改名并升回必填）是 CAS 版本戳。所有响应回带它。调用方原样回传即是并发校验。缺失、空串、null 仍走 -32602。section 的缺失教学消息写明两种合法值：上一响应的真实戳，或显式 `"unverified"`。

   戳材料分层：mtime 恰整秒 ⇒ 用全文内容哈希。否则用 mtimeNs+size。缓存键与戳同材料。

   措辞两态（2026-10-06 裁定 32 §7 改判裁定 30 的措辞三分叉）：

   - **戳一致**：才有资格说「文件版本没变」。同戳即内容相同，此时只可能是调用方抄错坐标，那不是版本问题。裁定 24 的「坐标对不上 ⇒ 照读 + `notices` 报新范围」这一支保留。
   - **戳不符**：一律回业务失败响应，无论调用方带的是定位凭据，还是 `content_offset` / `outline_from_line` / `start_from_line` 任意游标。原因落 `error` 字段。措辞仍不归因，不点名戳值。hint 给「重取目录」的可抄路径。

   **section 唯一哨兵**（2026-11-13）：完整字符串 `"unverified"` 只对 `smart_read_section` 表示调用方声明未比对。读当前磁盘文件，跳过版本比对；响应回带当前文件的真实 12 位戳，不回带哨兵；版本比对之后形成的响应都增加一条英文 notice，说明本次未比对、使用的是当前磁盘文件、下次原样回传响应里的真实戳。该 notice 不声称正文已经交付，并与 cwd 锚定 notice 同时保留。文件打开前的失败不加它。真实戳一致时不多发这条 notice。大小写变体、首尾空白、`latest` 及其他同义词都不是哨兵，仍按戳不符失败。outline 续读不认哨兵。search 不接收 `doc_version`，多传仍是 strict -32602。hint 仍只印真实戳。哨兵不改变 heading、行号、depth、游标和查无规则；坐标对不上时仍照读并报当前范围，但不得声称戳一致。

   文件没改时不得说「与当前版本不符」。那句话会把 Agent 推去白重取整份目录。

   **4.4 标题比对四级**

   冲突时标题优先、行号当校验。标题比对分四级，先精确后宽松：

   1. 整行照抄。
   2. 只抄标题文字。
   3. 前缀相等。此级只为被截断显示的超长标题而设。
   4. 剥自印尾注重比（2026-09-27 裁定 27）。**仅前三级全落空后启用。** 把 heading 末尾目录行自印的 `[tags]` 与 `{起-止 子节数 规模}` 尾注剥掉，再完整跑一遍前三级。剥的格式以 outlineRender 印刷源头为准，规模段为 UTF-8 字节数直印（2026-10-09 起 `2.6k` 缩写形废止——盲测实证真 Agent 会猜错缩写单位）。

   第四级有两条保护：

   - **先原样对、全落空才剥。** 真标题恰好撞尾注格式（如 `配置 {5-20 2 332}`）时，原样优先命中它自己，不被误剥。
   - **抄回来的比目录上印出的还长时不直接读，只进候选。** 剥尾只剥自印格式，普通超长文字不受影响。两侧剥井号要对称，且只认「`#` 串后紧跟空白」这种 ATX 标记，否则 `#define 用法` 这类标题会被多削一层。

   多解时用行号就近消歧，要求严格更近。消不了就回候选，不猜。

   **4.5 三态处置**

   - **一致** ⇒ 照读。
   - **坐标对不上** ⇒ 照读，并把新范围写进 `notices`。要不要重取目录由 Agent 决定。
   - **查无** ⇒ in-band 失败响应，附能直接抄的坐标。坐标载体是 `error` 字段，见第 6 条。查无时按该文档的真实档位填 `structure_level`，文档结构完好就填 `full`。

   **4.6 文头零散行**

   「查无」不含首标题前的文头零散行（2026-09-27 裁定 27 ①）。行号落在文头零散行（含 frontmatter 信息区）时，section 直读该区域整体原文。它不是章节，`section_path` 为 null（`section_id` 已于 2026-11-27 从 wire 移除，不再回带 null）。这条让 search 印出的任何行号都是有效定位凭据。

   **4.7 相对路径解析**（2026-10-01 裁定 29）

   `path` 为相对路径时，优先锚到客户端握手声明的 roots 项目根：

   - 恰好一个根下文件存在 ⇒ 读那份。
   - 多根都命中 ⇒ 回 in-band 失败响应，列出候选绝对路径。
   - 零命中 ⇒ 回文件不存在响应包装，列出根列表。
   - 客户端不支持 roots，或根列表为空 ⇒ 退回服务端 cwd 解析，且 `notices` 必须声明解析结果。
   - 绝对路径照旧不查 roots。

   roots 是便利锚点，不是安全边界。白名单照旧作用于最终路径。

   **响应回带的两个标识**

   内容寻址的 `section_id`（标题路径 slug + 同名去重）仍作内部索引键（`ParsedDoc.index`、tags 键、段落菜单缓存键），但**自 2026-11-27 起不再回带**——它从来不是入口（入参只有 `heading` / `section_line`），且内嵌去重后缀与截断规则，调用方自拼反而拼不出同样的串，是个误导源。不提供替代字段，需要标识的调用方拿目录里的标题链自拼即可。见 [DESIGN 去掉 wire 上的 section_id](docs/design/20261127_DESIGN_去掉wire上的section_id.md)。

   breadcrumb 一律回 `{line, upto, title}`（2026-09-27 裁定 25，2026-10-09 按裁定 32 §6.1 回写）。`line` 照抄给 `section_line` 即可接着读。`upto` 是该节结束行，只供导航，不是入参。`title` 是纯标题文本。裁定 25 中 status 与已读记录部分已随裁定 26 作废：status 工具删除，已读记账一并移除。

   相关文档：

   - [DESIGN 定位凭据改判](docs/design/20260925_DESIGN_章节定位把手改判.md)
   - [IMPL 裁定24](docs/tech/impl/20260925_IMPL_裁定24定位把手改判.md)
   - [IMPL 裁定27](docs/tech/impl/20260927_IMPL_裁定27heading整行照抄匹配.md)
   - [IMPL 裁定28](docs/tech/impl/20260928_IMPL_裁定28path必填与焦点退役.md)
   - [IMPL 裁定29](docs/tech/impl/20261001_IMPL_裁定29项目根锚定.md)

5. **截断必须可续读**。`truncated=true` 时必带 `next_content_offset`。切点落在语义边界（段落 `\n\n`）。硬切需码点对齐。

6. **业务失败走 in-band 错误响应**（2026-10-06 裁定 32：`error` 与 `structure_level` 各按实况）

   永不向协议层抛业务异常。仅用法错误走 -32602，即 zod strict 校验失败与按动作必填缺失。

   判定失败的唯一依据是 `error` 字段的有无。成功响应恒不带它。

   `structure_level` 只表达结构化提取程度，成功与失败响应都恒定回带。它不得兼任成败标记。失败响应的档位照实填：已读到文档 ⇒ 填该文档的真实档位（查无全绿文档 ⇒ `full`）。没读到文件 ⇒ 填 `none`。

   方案见 [DESIGN 裁定 32](docs/design/20261006_DESIGN_structure_level与error契约拆分.md)，落地记见 [IMPL 裁定 32](docs/tech/impl/20261007_IMPL_裁定32响应包装契约拆分.md)。

7. **依赖裁定口径**

   禁止依赖清单见 [DESIGN §2](docs/design/20260914_DESIGN_M1骨架.md)。

   新增运行时依赖（`dependencies`）须先在设计文档补裁定。它们进发布包，直接受第 2 项零网络、零持久化红线约束。

   开发依赖（`devDependencies`）不单独裁定，只在 DESIGN 的依赖登记表里登记（2026-09-22 裁定）。理由是 `files` 只发 `dist`+`README`，别人安装时 npm 不会带上 devDependencies，碰不到产品红线。逐条裁定会把裁定表变成噪声，稀释真正要紧的运行时裁定。唯一真实风险是供应链：开发依赖在开发机上有完整读写权限，但现有的 typescript、vitest 已是同等暴露。

   门禁工具链的开发依赖登记见 [DESIGN 门禁体系 §6.1](docs/design/20260921_DESIGN_代码基线与门禁体系.md)，数量以该表为准。

8. **代码目录分工**（2026-10-06 补，G22 闭环时成文）

   - `src/`：产品代码。进发布包，吃红线面。
   - `tests/`：测试。
   - `bench/`：度量台与性能语料。
   - `gate/`：门禁脚本。
   - `tools/`：跨面共享的开发助手代码。判据是被两个及以上开发面（tests、bench、gate 等）共用的纯开发期代码才进这里。它不进发布包（构建档只含 src），不进 src 红线面，但同等吃类型检查与 lint（已登记 `tsconfig.typecheck.json` 与 eslint `ALL_TS`）。

   只服务单面的留在各自目录：度量专用进 `bench/`，门禁专用进 `gate/`，测试专用进 `tests/helpers/`。

## 3. 文档体系（分层规则）

| 类型 | 位置 | 装什么 | 生命周期 |
| :--- | :--- | :--- | :--- |
| PRD | `docs/prd/` | 功能行为、接口契约、验收标准（不含技术实现） | 快照 |
| DESIGN | `docs/design/` | 技术方案、选型裁定、接口语义、错误分层 | 快照 |
| IMPL | `docs/tech/impl/` | 实现落地记录：校准常量、实现裁定、踩坑、文件清单 | 快照 |
| TECH | `docs/tech/`（`impl/` 之外） | 现状总结。长期规范类尚无目录，真有需求时再建。表里不挂不存在的目录 | 活文档 |
| BACKLOG | `docs/backlog/`（本地目录，.gitignore 排除） | 讨论草稿与工程待办：一件一文件，含背景、目标、范围与不做、验收口径（判据见下方「进篮判据」） | 活文档 |

- **本地待办目录的引用写法**（2026-10-10 改判：原「只写条目名」约定作废）：`docs/backlog/` 存讨论草稿与工程待办，属本地目录（.gitignore 排除；目录内自带独立 git 仓，改动在那边提交）。**开源读者看不到该目录，主仓受控 .md 不得以任何形式引用它的内容**——指向它的链接、条目名引用（『』「」引号包裹）、按 `BACKLOG_` 样式命名的条目文件名，一律不写。需要提及时只描述事件本身（例：「2026-10-07 工具描述长度体检（内部审查）」），不点名条目载体。机器把守：`gate/doc-links.mjs` 扫受控 .md 里指向 `backlog/` 的链接与条目点名（拦截模式见该脚本头注），挂 check 各档与 G16 文档快速通道。

  **2026-11-11 补充拍板**：上述禁令适用于普通正文、行内代码与围栏代码块中的任何位置；代码块和行内代码均不豁免，内部 backlog 链接或条目引用示例同样一律禁止，`gate/doc-links.mjs` 不为代码示例增设豁免。

- **文档流转**（本仓自闭环表述，不引仓外文件。开源后读者不该需要任何本机路径）。主线五步：

  1. PRD：需求与验收。
  2. DESIGN：方案先行并 commit。方案获批后才写码。
  3. 实现：代码 + 测试，门禁全绿。
  4. IMPL：实现记录，并向 DESIGN 回填引用。
  5. CR 审查：可选步，**须由实现者之外的独立会话执行**。修复记录追加回报告末尾。

  **三档入口**：大 → PRD。中 → DESIGN。小 → 直接实现留 IMPL。

  **进篮判据**：问「现在要不要为它开一条主线」。不要就进篮。本仓取值：一件一文件，条目含背景、目标、范围与不做、验收口径。**给当前主线加的顺手步骤不算 backlog。** 捕捉与执行分成两个动作。

- **快照 ≠ 永不改动**（2026-10-05 固定）。三档一刀切：

  - **做法换了 / 前提被推翻 ⇒ 回写那份原文。** 改成最新现状，并在改动处注明日期。不另起同号新文件。判据是照旧文做会做错事（例：某篇写「工具集共四个」，而第四个已随裁定 26 删除。留着就有人把 status 加回来，正面撞 §2.1）。
  - **实现细节 ⇒ 进 IMPL。** DESIGN 原位留指针，不并回细节层级。
  - **状态自述过期 ⇒ 不追改**（「本文尚未落地」「当时还没做」那类）。那是成文时刻的话，追改反而毁掉历史。当前进度细节一律现查 `git log`，不在文档里维护。
  - **方案完结 ⇒ 头部加交付状态行（2026-10-11 用户改判，改「不在文档里维护」的绝对口径）**。方案覆盖的全部条目落地交付（含审查收口）时，在文档最前面加一行交付状态：写「已完结 + 定稿日期」，附查证方式（git log 范围 / check 命令），不写进度百分比等易腐值。完结标记不是进度维护，是给后来读者的一眼判据——不标，读者分不清「进行中」还是「已收口」。先例：M4 search DESIGN 头部（20261011）。文档内「还没交付」类的成文时刻小节不作废，但以状态行为准。

  一句话：**改「怎么做」回 DESIGN，改「具体怎么落的」进 IMPL，「当时说到哪一步」谁都不改——只有「整个方案完结了」要在头上标一行。**

- **方案与实现分家**：DESIGN 只写「怎么做」的方案与裁定。校准值、实现细节、踩坑进 IMPL，DESIGN 原位留指针。
- **易腐值零抄写**：测试数、分数、进度等能现查的值不写进文档，只写「在哪查、怎么查」（跑 `pnpm test`）。快照里的历史数值必须带日期。
- **改代码的会话负责同步文档**：触碰核心模块时同步 DESIGN、IMPL 对应小节，同一 commit 内完成。
- **命名**：快照类 `YYYYMMDD_类型_主题.md`，日期为创建日。归档加尾缀 `_归档YYYYMMDD.md`，就地改名，不另开 `archive/` 目录。（本仓文档至今零归档，此惯例尚未被行使。）

## 4. 工作流约定

- **验证命令**（三档，2026-09-24 起。原「三门禁」已被钩子取代）：

  - `pnpm run check` 是默认档。并行跑：脏区守护、依赖白名单、lint 对基线、重复代码对基线、fixture 哈希钉死（2026-10-06 新增）、文档引用守卫（2026-10-07 新增）、定向格式、类型检查、全量测试。再独占串行跑性能守卫确定性检查项。
  - `check:fast` 只跑秒级档，即 CORE 组 + 定向格式。
  - `check:full` 再加构建、knip 与完整性能守卫。

  **提交前不必手跑。** `.husky/pre-commit` 跑的就是默认档（2026-09-24 门禁批 4 首次实弹已验证会拦）。

- **钩子四层与禁改项**：

  - `pre-commit`：并行检查。
  - `commit-msg`：`type(scope): 中文描述`，≤72 字，禁句号结尾。规则在 `gate/commit-msg.mjs`。
  - `post-commit` / `post-checkout`：转调 `.git/hooks` 下的 Qoder AI 统计埋点。该埋点机制已被 Qoder 产品端废弃（2026-10-05 裁定）。两份转调保留无害（空调用、`|| true` 不挡路），不再守护任何东西，删留皆可。

  棘轮基线在 `gate/lint_baseline.json` 与 `gate/dup_baseline.json`，自描述，含工具版本。收紧用 `pnpm run ratchet:tighten`，只向下。换 ESLint 大版本须重建基线（2026-10-09 起 init 带护栏：任一维度变松即中止，仅 `pnpm run ratchet:init -- --force` 且 tool_version 确已变更才放行；check 各档另挂基线完整性守卫，工作区基线松于 HEAD 即红；阈值字段必须是有限数字，字符串或缺字段形态在守卫与读取侧都硬报错——手改基线 JSON 这条路也堵死）。

- **条件门禁：性能守卫**。触发条件是改动以下任一处：

  - 度量台 import 图覆盖的 src 模块。触发名单由 `gate/check.mjs` 从 `bench/*.ts` 的 `../src/…` import 反推，再加 src 内传递闭包。2026-10-06 起不再手写名单。
  - `bench/` 下任何文件。

  触发后另跑 `pnpm run check:perf` 并全绿。阈值真源在 `bench/verify-perf.ts`。缺语料或语料 `scale≠1` 一律硬报错，静默跳过等于守卫不存在。

  **钩子里跑的是确定性检查项**，即 `pnpm run check:guard`，2 轮约 6 秒（2026-10-06 实测墙钟 6.4 秒，含 npm/tsx 启动开销）。它只在暂存文件触及上述路径时跑。

  耗时与稳态两类检查项只在 `check:full` 跑，并且是全档里唯一的串行项。原因是耗时判定与别的检查抢 CPU，会被自己的噪声判红（实测）。

- **提交纪律**：每完成一个可交付单元主动提交。具体 6 条见 §4.1（默认 Worktree、看现场与定向 add、禁裸 stash）。
- **里程碑推进**：按 M1 → M2 → **M2.5** → M3 → M4 推进。**当前任务来源是本地待办目录 `docs/backlog/`（独立 git 仓、不入主仓——公开读者不可见，改动在那边提交）**：M2.5 主线已完成，现行任务以该目录各文件为准；[M2.5 设计 §11](docs/design/20260921_DESIGN_token经济与结构保真修订.md)（含 §10 裁定表）是 M2.5 期间的来源，已随主线完成转历史。PRD 第七部分只有 M1-M4 产品级里程碑。每个里程碑收尾时依次做：全量验证 → DESIGN/IMPL 同步 → 提交。IMPL 新开一篇，按日期命名。（2026-10-09 该目录 §二-6 改口：原文"当前任务来源是 M2.5 设计 §11"已过时——M2.5 清单 1-10 条已全部落地销项。）
- **降级路径不抛异常**：任何失败路径（文件不存在、二进制、解析失败）都要有自动化测试。

### 4.1 并行协作与 worktree 纪律（6 条）

> 多 Worker 并行开发、修复或独立审查一律默认使用隔离 `git worktree`。共享文件谁在改，用 `git status` 与 `git log -- <路径>` 现查，不在本文件登记名单（登记即腐）。

1. **多 Worker 并行与隔离验证默认用 worktree**。开发新任务、多路并发或做高风险试验一律在主仓同级目录执行 `git worktree add ../<repo>-wt-<topic> -b <branch>`，不在主工作树直接切分支并发施工。新 Worktree 内执行 `pnpm install --frozen-lockfile --prefer-offline`（复用同盘全局 `pnpm-store` 硬链接秒级就绪 `node_modules` 并自动触发 `prepare` 重建 `.husky/_` 钩子，无需退回主仓验门禁；严禁开发树用目录联接挂主仓 `node_modules`）；同步方向固定为主分支合入 Worktree，合入主干须用户明示授权，合入后立即 `git worktree remove` 回收。
2. **通用暂存纪律与 DAG 单行串行特例兜底**。开工先跑 `git status` 与 `git log --oneline -5`；只定向 `git add <路径>`（禁 `git add -A` / `.`），提交前用 `git diff --cached` 核对区块归属。仅当任务落到强制串行的 DAG 单行节点确需共享同一工作区时，额外严守防踩踏底线：不触碰他人未提交改动、禁裸 `git stash` / `git stash pop`（临时实验用 `git checkout -- <己方路径>` 精确还原）、同文件混改只局部暂存己方 hunk、改写历史前核对 HEAD 哈希。
3. **共享文件按类别认域**。`AGENTS.md`、`package.json` 与锁文件、`src/config.ts`、同名 DESIGN 文档都是高频冲突面。改前先确认无人在途，改后立即同步引用处（见 §3「改代码的会话负责同步文档」）。
4. **改判须回改原小节并写状态**。任何改判要回改对应裁定行或 § 小节。未经裁定的建议不得写成「裁定」。一次改判常牵动多处，落地前全文搜关键词，确认没有留旧口径。
5. **数字必须现测**。写进文档或结论的数字，要标测量时间与工作区状态；仓库规模与豁免计数直接跑 `pnpm run stats`（`gate/report-stats.mjs`），不再人工手数。旧数字只作背景，并声明可能失效。
6. **对齐阶段单独守**。讨论设计时一次只议一条。先摆真实输入输出，再要判断。落档范围严格等于被点名的内容。未获明确放行不改源码，「看起来同意」不算放行。

## 5. 规则 ↔ 机械执行器对照表（`/correct` 活表）

> 每条已发生 ≥2 次的错误优先升至架构 / 类型 / 门禁 / 测试，靠机器挡死；新增同类规则或修复重复犯错时同步维护本表。

| 规则 | 层级 | 机械执行器 |
| :--- | :--- | :--- |
| 零网络 / 零子进程 / 禁正则解析 Markdown / 窄规则禁 `Array.from` 替代码位原语 | L2 Lint | `gate/eslint-rules/{no-network,no-exec,no-regex-markdown,no-array-from-codepoint}.mjs`（`src/` 全目录零 `no-regex-markdown` 豁免由 `tests/integration/text-adversarial.test.ts` 钉死） |
| 禁裸构造 Runtime / Server 污染本机配置 | L2 Lint | `gate/eslint-rules/no-bare-runtime.mjs` |
| ESLint 受控白名单扫描 & AST 级 `eslint-disable` 审计（覆及 `tools/` 与 `gate/`） | L2 Lint + Gate | `eslint.config.mjs` 顶层白名单 `ignores`（自动排除任意未知未跟踪工具目录）；`gate/disable-audit.mjs` + `gate/lint-count.mjs`（严格 UTF-8 解码 + AST 解析注释，捕获多行 blanket disable 且零字面量误报；`tests/unit/batch2Gates.test.ts` 覆盖） |
| 零外部运行时依赖（ESM 分片 bundle）& 发包表面契约 | L2 Gate | `gate/deps-allowlist.mjs`、`gate/check-pack.mjs`（`pnpm run check:pack`） |
| `src/` 分层方向与新子目录登记（单一真源） | L1 + L2 Gate | `.dependency-cruiser.cjs`（`pnpm run check:deps`，含 `no-unclassified-src-dir`；`tests/unit/depGuard.test.ts` 负向钉死） |
| 禁引用未公开草稿目录、主仓本地相对断链（mdast）与本机绝对路径泄露 | L2 Gate | `gate/doc-links.mjs`（挂 CORE 与文档快速通道；断链走 `remark-parse` mdast，草稿目录与本机绝对路径泄露全文含代码块扫描；`tests/unit/gateChecks.test.ts`、`tests/unit/batch2Gates.test.ts` 覆盖） |
| 三工具契约 ↔ CLI 旗标单一映射源 ↔ 参考手册参数表同步（契约文档快通道不跳过） | L1 架构 + L2 Gate + L3 Test | `src/cli/paramSpec.ts`（CLI 旗标单一映射源）；`gate/predicates.mjs` `isContractDoc` + `gate/check.mjs`（契约文档快通道自动加跑 parity）；`tests/integration/cli-mcp-parity.test.ts`、`tests/integration/server-contract.test.ts` |
| 响应单出口附加公共 notice & hint 必带 `doc_version` | L1 架构 + L2 类型 | `withLoadedDoc` 隐藏底层加载出口（`src/orchestrate/docLoad.ts`）；`EnvelopeInput` 判别联合与必填 `docVersion`（`src/envelope.ts`、`tests/unit/envelope.test.ts`） |
| 最终整响应在公共 notice 之后再过字节硬闸 | L1 架构 + L3 Test | `finalizeDelivered`（`src/envelope.ts`）；`tests/integration/final-response-gate.test.ts`（2026-12-22） |
| 截断与续读文案只从本次交付事实渲染 | L1 架构 + L3 Test | `src/deliveryDiagnostics.ts`；`tests/integration/delivery-diagnostics.test.ts`（2026-12-22） |
| 文本底层原语统一（无正则剥 `#`、码位零分配、CRLF/代理对/`İ` 防御） | L1 + L2 Lint + L3 Test | `src/util/text/{codePoints,stripHeadingHashes}.ts`、`smart-read/no-array-from-codepoint`、`tests/unit/codePoints.test.ts`、`tests/integration/text-adversarial.test.ts` |
| 棘轮基线只收不松、重复率两位小数稳定比对 & 测试语料哈希不可偷改 | L2 Gate | `gate/baseline-integrity.mjs`（本地对 HEAD；CI 与 Publish 均另对 `SMART_READ_BASELINE_REF`）、`gate/dup-count.mjs`、`gate/ratchet.mjs`、`gate/fixture-hashes.mjs` |
| 文档快速通道不把源码扩展名或重命名后的新名当成纯文档 | L2 Gate | `gate/predicates.mjs` 的 `ROOT_DOC_FILE` 与 `STAGED_NAME_ARGS`（`--no-renames`）；`tests/unit/gateChecks.test.ts`（2026-12-22） |
| 文档与报告规模计数不靠人工手数 | L2 Script | `pnpm run stats`（`gate/report-stats.mjs`，带 HEAD 与脏区状态） |
| 本地门禁与远端跨平台 CI 一致 & 发布前分片感知单包仓外隔离三工具冒烟原包发布 | L2 CI | `.github/workflows/ci.yml`（Linux Node 22/24 + Windows Node 24 矩阵 + `smoke-node20`，`fetch-depth: 0`，`check:pack`，check 步带可信基线，两平台实跑 `node gate/release.mjs --verify-pack`）；`.github/workflows/publish.yml` + `gate/release.mjs` / `gate/release-lib.mjs`（单次打包仓外隔离离线安装 + `dist/chunks/*.js` 分片与依赖边界校验 + CLI/MCP 三工具业务成功冒烟后直接发布同一 `.tgz` 并同步 MCP Registry）；`tests/unit/correctGates.test.ts`、`tests/unit/releaseVerify.test.ts`、`tests/unit/batch2Gates.test.ts` |
| 多 Worker 默认隔离 Worktree、DAG 单行串行特例下定向 `git add`、设计对齐先摆输入输出再拍板 | L4 Docs | 属判断类规则，留本文 §4.1 人工与协作约定 |
