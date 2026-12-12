# IMPL：配套 CLI（与 MCP 能力对齐）

> 日期：2026-11-14 · 对应 DESIGN：[20261114_DESIGN_配套CLI与MCP能力对齐](../../design/20261114_DESIGN_配套CLI与MCP能力对齐.md)（定稿 `b2bdd45`）
> 范围：新增 `smart-read` 命令行入口。MCP 服务端行为、工具集、参数、wire 字段与响应文案一字未改。

## 一、落地前的现状：本仓没有 CLI

在这之前，`smart-read-mcp` 是唯一交付面，它只能以 stdio 起服务、由 MCP 客户端驱动。想在不进 Agent 上下文的前提下看一份文档的目录或某一节，只有三条路，各有硬伤：

1. **起 MCP 会话**：要客户端、要握手、要按协议收发。人想瞄一眼目录，代价是配一个客户端。
2. **`npx tsx` 直调 handler**（`bench/measure-perf.ts` 的用法）：能拿到 `Envelope`，但输出是 JSON，且每条 hint、notice、`doc_version`、`payload_bytes` 都在里面。人在终端上读这个，噪音远大于内容。
3. **自己 grep / sed 切**：失去结构感知，切点不对齐语义单元，正是本产品要解决的问题。

结构性缺口在**成本曲线**：MCP 的返回字节必然进模型上下文，成本与文档大小成正比。一份 2 MB 的文档，即使只想读其中一节，MCP 侧也躲不开"响应进上下文"这一步。CLI 加 `-o` 后正文直接落文件，成本变成与查询次数成正比——这是 DESIGN §二 判定"互补而非替代"的核心依据。

## 二、实现要点

### 2.1 目录与文件清单

| 文件 | 职责 |
| :--- | :--- |
| `src/cli/args.ts` | 手写参数解析。动作判定、旗标白名单、数值范围、码位上限 |
| `src/cli/render.ts` | 从 `Envelope` 取 `payload.structure.outline` / `payload.content` / `payload.results` 三段文本，末尾换行归一 |
| `src/cli/main.ts` | 动作派发、退出码映射、`-o` 写盘、stderr 诊断 |
| `src/cli/index.ts` | `bin` 入口：解析 argv → `runCli` → 写 stdout/stderr → 置退出码 |
| `tests/helpers/cli.ts` | spawn 生产入口的进程助手（假家目录隔离） |
| `tests/unit/cliArgs.test.ts` | 参数解析单测 |
| `tests/integration/cli-actions.test.ts` | 三动作、退出码、降级路径、全等断言 |
| `tests/integration/cli-bytes.test.ts` | 省 token 的可执行断言 |

### 2.2 业务复用：一行业务逻辑都没有复制

三个动作分别直接调 `router.ts` 的 `handleOutline` / `handleSection` / `handleSearch`——与 `server.ts` 调的是同一批函数、同一份响应包装。CLI 只做两件事：把参数翻译成 `OutlineArgs` / `SectionArgs` / `SearchArgs`，再从 `Envelope.payload` 里取那段已经渲染好的字符串。

这条是"CLI 与 MCP 输出逐字一致"能成立的唯一做法。任何在 CLI 侧重新拼装目录行或命中行的写法，都会在某个边界（超长标题截断、tags 排序、命中行取窗）上漂移。

### 2.3 只剥 JSON 的皮

2026-11-14 用户两次拍板，第二次收紧了第一次：

- 第一次：「不输出 JSON，纯文本更省 token」。
- 第二次（定稿 `b2bdd45`）：「**只剥外层，不重新设计格式**」。

第二次拍板推翻了我在第一次之后写的中间版本——那个版本把 search 输出重排成 `行号: 命中行文本`，还计划裁掉目录行的 tags。这是重新设计格式，与"MCP 与 CLI 能力对齐"的立项前提冲突：一旦 CLI 有自己的格式，两边就不再是同一件事，验收也失去可对照的基准。定稿后的实现里：

- outline 原样打印 `payload.structure.outline`，`{起-止 子节数 规模}` 尾注与 `[tags]` 全部保留；
- section 原样打印 `payload.content`；
- search 原样打印 `payload.results`，命中行仍是 `行号 方式: 原文`，锚点行仍是 `## 标题 {起-止}`。

### 2.4 `doc_version` 走既有哨兵，不私开通道

`smart_read_section` 的 `doc_version` 是必填。CLI 没有"上一响应"可回传，故一律传完整字符串 `"unverified"`——这是 2026-11-13 落地的既有哨兵，语义是"读当前磁盘文件、跳过版本比对"，响应仍回带真实戳。CLI 是它最正当的使用者：一次性命令，无并发校验需求。

不传空串、不传伪造戳、不在 `src/` 侧为 CLI 改必填规则。

### 2.5 构建：两个 bin 入口

`esbuild.config.mjs` 从单入口改成 `entryPoints` 的 `{ in, out }` 形态：

```js
entryPoints: [
  { in: "src/index.ts", out: "index" },
  { in: "src/cli/index.ts", out: "cli" },
],
```

`package.json` 同步加 `bin.smart-read: "dist/cli.js"`，`bin.smart-read-mcp` 保持不变。

**踩坑**：初版写成 `entryPoints: ["src/index.ts", "src/cli/index.ts"]` + `outdir: "dist"`，esbuild 会保留源目录层级，产出 `dist/cli/index.js`，而 `bin` 要的是 `dist/cli.js`——装上包后 `smart-read` 指向不存在的文件。改成 `{ in, out }` 显式命名才对齐。这类错配在 `npm run check` 里不红（类型检查与测试都不碰产物路径），只有 `check:full` 的构建档加人工 `dist` 核对才能逮到，故记在这里。

两个入口各自带一行 shebang（源文件首行），不用 esbuild 的 `banner`——加 banner 会出双 shebang，Node 只剥第一行，第二行直接语法错误（2026-10-12 release 冒烟已实逮过同款）。

### 2.6 退出码映射

判定用的是 MCP 现成的契约字段，不是猜错误文案：

| 情况 | 判据 | 退出码 |
| :--- | :--- | :--- |
| 成功 | 无 `error`，且搜索有命中 | `0` |
| 正常降级（无标题文档、空文件） | 无 `error` | `0` |
| 章节找不到 / 行号越界 | 有 `error`，且响应带 `doc_version`（文档已读到） | `1` |
| 搜索无命中 | 无 `error`，但 `payload.total_hits === 0` | `1` |
| 文件不存在 / 非 Markdown / 二进制 / 超限 / 白名单拒绝 | 有 `error`，且响应无 `doc_version`（文件没读成） | `2` |
| 参数不合法 | 解析层拒，不进业务 | `2` |
| `-o` 写入失败 | `writeFile` 抛错 | `2` |

**区分 1 与 2 的判据是 `doc_version` 的有无**。PRD §4.2 已定：「拒读/查无文件等无文档可戳的响应包装没有戳」。戳在 ⇒ 文档已解析在手，失败发生在定位阶段，属业务查无；戳不在 ⇒ 文件根本没读成，属环境错误。用这个字段而不是匹配错误文案，是因为文案会改、字段的有无是契约。

搜索的"无命中"在 MCP 侧是**成功响应**（`total_hits: 0`，不带 `error`），故单独按条数判，不能靠 `error`。

## 三、验收对照

DESIGN §八 共 11 条，逐条落点：

| # | 验收项 | 落点 |
| :--- | :--- | :--- |
| 1 | 三动作各有集成测试 | `cli-actions.test.ts`「验收 1/2」组 |
| 2 | 默认输出是地图，不含正文 | 同组末条，断言正文整句不出现 |
| 3 | `-o` 后 stdout 为空、文件与 stdout 一致 | 「验收 3」组，三动作各一条 |
| 4 | 退出码三档 | 「验收 4」组，0/1/2 共 8 条 |
| 5 | 四种降级路径不抛异常 | 「验收 5」组 |
| 6 | CLI 与 MCP 正文一致 | 「验收 8」组 + 源文件行区间逐字节对照 |
| 7 | 无 JSON 与元数据字段名 | 「验收 7」组（见下方偏差说明） |
| 8 | 三条全等断言 | 「验收 8」组，`toBe` 非近似 |
| 9 | 省 token 实测 | `cli-bytes.test.ts`（可执行断言）+ 本文 §四 |
| 10 | 三档检查全绿 | 见 §五 |
| 11 | 独立对抗审查 | 已完成两轮，收口见 §九 |

### 3.1 验收 7 与验收 8 的字面冲突及处置

验收 7 要求 stdout 禁止出现 `{`、`}`、`"`；验收 8 要求 outline 的 stdout 等于 `payload.structure.outline`。而目录行天然带 `{起-止 子节数 规模}` 尾注、锚点行天然带 `{起-止}`——**两条字面冲突**。

按 DESIGN §4.2/§4.4「原样保留尾注与锚点行形态」的明确拍板，取验收 8 优先：验收 7 对 outline 与 search 只查**元数据字段名**（`structure_level`、`doc_version`、`payload_bytes`、`next_actions_hint`、`notices`、`structure_quality`、`file_meta`、`breadcrumb`、`children`），不查花括号与引号；对 section（纯正文）查全套。

这不是放宽标准。验收 7 的立意是"不输出 JSON 信封与元数据"，而那对花括号是 MCP 内容本体的一部分，剥掉它就是重新设计格式——恰好是验收 8 要防的。

## 四、省 token 实测

**对照口径：MCP 响应的 `payload_bytes`，不是整份响应**（验收 9 要求写清）。`payload_bytes` 只量 `JSON.stringify(payload)` 的 UTF-8 字节，不含 `structure_level`、`doc_version`、`next_actions_hint`、`notices` 这些信封字段——那是更保守、对 CLI 更有利的基线。拿整份响应比会夸大结论，故不采用。

**测量时间**：2026-11-14 20:50（工作区含本次全部改动，未提交；`dist` 由当次 `npm run build` 产出）。
**样本**：`tests/fixtures/structured-3-levels.md`（34 行、3 层标题）。

| 动作 | CLI stdout 字节 | MCP `payload_bytes` | MCP 整份响应字节 |
| :--- | ---: | ---: | ---: |
| outline | 480 | 1132 | 1733 |
| section（标题「服务划分」） | 132 | 874 | 1638 |
| search（「网关」） | 664 | 811 | 1073 |

三档全部满足 `CLI stdout < payload_bytes`。差距的来源是信封与元数据：outline 的 payload 里 `file_meta`、`reading_guide`、`doc_meta` 与目录文本同处一份 JSON；section 的 payload 含 `children`、`breadcrumb`、`section_path`、`section_id`、`direct_bytes`/`subtree_bytes` 等导航字段，而 CLI 只印正文。

审查返修（见 §六）后重测仍是 480 / 132 / 664——`composeOutput` 的"恰好一个尾换行"改动在 outline 与 search 上是净零（payload 本无尾换行，补的那一个正是终端需要的），在 section 上也是净零（payload 自带尾换行，不叠加）。数字不变本身就是"只剥皮"的旁证。

**数字会腐**，故真正的守卫是可执行断言 `tests/integration/cli-bytes.test.ts`（每次 `npm test` 重跑）。上表只作本次落地的快照。

## 五、检查结果

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | 通过（`src/cli/` 在 `tsconfig.typecheck.json` 的 `include` 覆盖内） |
| `npm run build` | 产出 `dist/index.js`（1012 KB）与 `dist/cli.js`（546 KB），两个 shebang 各在首行 |
| `npm run check` | 全部 11 项通过 |
| `npm run check:perf` | 通过（22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽） |
| `npm run check:full` | 全部 13 项通过 |

`src/cli/` 进 lint 面：`eslint.config.mjs` 的 `ALL_TS` 已含 `src/**/*.ts`，无需改动。新代码同样吃红线规则（`no-regex-markdown` / `no-network` / `no-exec`）——CLI 不碰正则解析结构、不发网络、不起子进程。

`knip` 的 `entry` 原为 `["gate/*.mjs", "bench/*.ts", "bench/eval/*.ts", "tests/**/*.test.ts"]`，不含 `src/index.ts` 也不含 `src/cli/index.ts`——两个 bin 入口都不在 entry 里，但它们的导出由 `server.ts` / `main.ts` 的调用关系带到。

**两处门禁实拦记录**（都不是放宽基线解决，而是改代码）：

1. `lint 计数对基线` 首跑红：`buildOptions` 的 `complexity` 13 > 10。拆出 `readPositionals` 与 `pickAction` 两个纯函数后归零。没有调 `ratchet:tighten` 或改基线。
2. `死代码 knip` 首跑红：`EXIT_OK`、`EXIT_NOT_FOUND`、`CLI_ENTRY` 三个导出与 `Action` 类型在包内被用、但对外无消费者。去掉 `export` 关键字即清零——它们本就是文件内私有。

### 5.1 描述长度双闸不受影响（真实 `tools/list` 复测）

CLI 不改 MCP 工具集、参数或描述文案，但"改了 `package.json` 的 `bin`、动了构建入口"这件事必须验证没波及 wire 契约。用真实 `tools/list`（`dist/index.js` 走 stdio）复测：

**测量时间**：2026-11-14 20:27，工作区含本次全部改动，`dist` 由当次 `npm run build` 产出。

| 工具 | description（UTF-16 码元） | description（UTF-8 字节） |
| :--- | ---: | ---: |
| `smart_read_outline` | 1221 | 1230 |
| `smart_read_section` | 1287 | 1296 |
| `smart_read_search` | 1368 | 1376 |

工具级闸是 1500 码元 + 1900 字节，最大值 1368 / 1376，均有余量。参数级只守 1900 字节，实测最大是 `smart_read_section.heading` 的 646 字节。

工具数 3、参数数 14，与改造前一致——CLI 没有增删任何工具或参数。守卫是 `tests/smoke/handshake.test.ts` 的 `expectDescriptionBudgets`（每次 `npm test` 重跑），上表只作本次快照。

## 六、踩坑与实现裁定

1. **末尾换行只补一次，且必须与 `-o` 共用同一份字节**。`payload.content` 在节末是空行时**自己就以 `\n` 收尾**。初版 `composeOutput` 无条件拼 `text + "\n"`，那种文档上会多出一个空行，导致与 MCP 文本的全等断言失败。改成"已有尾换行就不再补"。`-o` 写的是 `composeOutput` 的同一份结果，故验收 3 的"文件内容与 stdout 一致"天然成立。
2. **`depth` 上界照 zod 取 6**。MCP 侧 `.min(0).max(6)`，CLI 不补这一层就会让 `--depth 99` 静默走进业务逻辑（`readSection` 按 depth 递归，越界不报错但语义已偏离契约）。
3. **`context` / `limit` 的上界不在 CLI 判**。MCP 对它们是**钳制**（`searchMaxContext` / `searchMaxHits`），不是报错。在 CLI 设上限就等于把"只能往下调"抄成第二份阈值，两处必然漂移。
4. **`heading` / `query` 的码位上限必须在 CLI 补**。CLI 直接调 handler，绕过 zod strict，不补这层校验，MCP 会拒的输入在 CLI 上会静默走进业务。上限取 `CONFIG.headingMaxChars` / `CONFIG.searchQueryMaxChars`（与 zod 同源常量），计数按 Unicode 码位。
5. **`tagTokenizer` 必须按配置解析**。`tags` 参与目录行渲染，CLI 若固定用 ICU 而用户配置了 `jieba`，同一份文档的目录行就会与 MCP 不一致——直接破坏全等断言。故 `main.ts` 的 `createRuntime()` 复用 `index.ts` 同款的 `resolveTagTokenizer` 异步回填。
6. **测试必须 spawn 真进程**。`-o` 是否安静、退出码几档、stdout 与 stderr 是否混流，都是进程级事实；且生产入口是裸 `new Runtime()`，会读执行机本人的 `~/.smartread/config.json`（2026-10-06 缺陷 2）。测试把 `HOME`/`USERPROFILE` 指到 `tests/.tmp/cli/home/` 隔离。
7. **`process.exitCode` 而非 `process.exit()`**。后者会丢弃未排空的 stdout 缓冲，管道末端是提前关闭的 `head` 时可能截断已有输出。

## 七、独立审查返修（2026-11-14，第二轮）

机械预审对 `6c65e21` 报了 13 条。逐条处置如下，全部改代码、未放宽任何门禁或基线。

### 7.1 输出全等（P1-1）

**问题**：`composeOutput` 无条件在末尾补 `\n`，导致 `stdout !== payload 文本`；而测试用 `stripTrailingNewline` 把差异抹掉再比，等于自己给自己发合格证。

**裁定**（用户）：保留那个结尾换行——CLI 输出以换行结尾是终端惯例，`head`/`grep` 依赖它。但测试不许 strip 绕过。

**落地**：`expectPayloadPlusOneNewline` 断言 `stdout === payload 文本 + "\n"`（payload 自带尾换行时不叠加），并额外断言"恰好一个换行"（`endsWith("\n")` 为真、`endsWith("\n\n")` 为假）。`-o` 写出的文件走同一份 `composeOutput`，故同样以单个换行结尾。

`composeOutput` 本身**没有改逻辑**——它原本就是"已有尾换行则不叠加"。真正的问题是测试用 strip 掩盖了"多一个换行"的可能，改为全等后这条可能性被封死。

### 7.2 参数边界（P2-2、P2-3）

**P2-2 取值不看下一个 token**：`--search --depth` 会把字面量 `--depth` 当查询词，`-o --limit` 会写出名为 `--limit` 的文件。

**落地**：`takeValue` 在下一个 token 是**已知旗标**时按缺值拒绝，并提示 `--flag=value` 逃生门。字符串旗标（`--search` / `--doc-version` / `-o`）的下一个 token 以 `-` 开头也拒——那几乎一定是漏值。数值旗标**放行负号**，让 `--content-offset -1` 走到范围检查报"必须至少 0"，而不是误报缺值。

同时补上 `--flag=value` 形态（只认第一个 `=`，值里允许再出现 `=`，路径常见）。

**P2-3 原型链污染**：`FLAG_TO_KEY` 原是对象字面量，`--__proto__`、`--constructor`、`--toString` 会沿原型链被当成真旗标。

**落地**：改成 `Map`，只认自己有的键。测试逐个钉了 5 个原型属性名。

### 7.3 诊断与管道（P2-4、P2-5、P2-7）

**P2-4 notices 全丢**：三个 runner 都不读 `envelope.notices`，「请求未被原样满足」类诊断全部蒸发。

**落地**：按关键词白名单**选择性**转发，不做无差别转发。白名单取"未交付 / 未按原样交付"语义：`truncated`、`were omitted`、`is outside`、`falls in child section`、`does not match`、`Already at the end`、`only the envelope` 等。解释呈现形态的 notice（目录格式说明、tags 截断说明、search 方法说明）不转发——那在 MCP 里是为了让 Agent 少一轮试错，终端上是纯噪声。

成功且无异常的路径 stderr 保持为空（有测试钉死）。

**P2-5 EPIPE**：`smart-read big.md | head -1` 会让下游读够就关管道，随后的 write 抛 EPIPE，Node 打未捕获异常栈。

**落地**：`writeChunk` 的 try/catch 拦同步抛出的 EPIPE；两个流各挂一次 `error` 监听拦延迟抛出的（写缓冲排空是异步的，try/catch 接不到 error 事件）。只吞 `EPIPE` / `ERR_STREAM_DESTROYED`，其余写错误（ENOSPC、EACCES）照常上抛——静默真故障等于谎报成功。

实测（2026-11-14 20:47，spawn 后主动 `stdout.destroy()` 模拟 `head`）：退出码 0，stderr 只有那条正常的续读指引，无异常栈。

**P2-7 诊断直写流 + 分词器急加载**：`createRuntime` 里直接 `process.stderr.write`，in-process 调用看不到；且 section 动作不碰 tags 却仍解析分词器。

**落地**：诊断改为经 `CliRun.stderr` 返回，由入口统一写出。`createRuntime(needsTagTokenizer)` 只在 outline / search 解析分词器——section 只交付正文，不付 jieba 的词典初始化成本。

### 7.4 `-o` 覆盖源文件（P2-6）

**问题**：`smart-read doc.md "Section" -o doc.md` 会把源 Markdown 静默替换成该节文本。

**落地**：`outputCollidesWithInput` 用 `identityKey` 比对（拆符号链接 + Windows 大小写/斜杠归一），因为 `-o ./Doc.MD` 与 `-o doc.md` 在 NTFS 上是同一个文件。命中则退出码 2、stderr 说明、**源文件一个字节不动**（有测试逐字节核对原文）。

### 7.5 续读指引不可执行（P3-13）

**问题**：stderr 印 `--outline-from-line`，但 CLI 根本没有这个旗标，照抄就是未知旗标。

**裁定**（用户）：加上这个旗标——`outline_from_line` 是 MCP 已有能力，加它不引入新产品语义，符合"与 MCP 对齐"。

**落地**：新增 `--outline-from-line`，并**同时新增 `--doc-version`**。后者不是扩大范围，而是让前者的指引真正可执行：MCP 的 outline schema 对 `outline_from_line` 挂了「`doc_version` 必填」的 refine，只给游标会吃 -32602。实测（20:47）只抄游标退出码 2，两个都抄才退出码 0。

stderr 的指引现在把两个值都印全（戳加引号）：

```
smart-read: outline truncated; continue with --outline-from-line 5435 --doc-version "083f046a927b" (path "...")
```

测试把 stderr 里这两个值正则抓出来原样回喂，断言退出码 0 且续读窗不含第一窗首条——这才叫"可执行"。

### 7.6 一致性（P3-8、P3-9、P3-10、P3-11、P3-12）

| # | 问题 | 落地 |
| :--- | :--- | :--- |
| 8 | `package-lock.json` 的 bin 仍是旧的 | `npm install --package-lock-only` 重新生成，`packages[""].bin` 现含两个入口 |
| 9 | esbuild 头注仍写「单文件 dist/index.js」 | 改成「两个 bundle」，并说明为什么用 `{ in, out }` 而非字符串数组 |
| 10 | `gate/release.mjs` 只校验 `dist/index.js` | 扩展：`dist/cli.js` 必须存在、≥100 KB、以 `#!` 开头、含用法串或业务痕迹 |
| 11 | `total_hits` 缺失时静默变 0 | 非数字按形态错误返回 `null`，与其它访问器一致——否则一次 payload 漂移会被伪装成"搜索无命中" |
| 12 | helpers 里嵌套三元 | 拆出 `exitCodeOf` |

### 7.7 本轮新增测试

- `tests/unit/cliArgs.test.ts`：+17 条（旗标取值边界、`=` 逃生门、原型链污染、`--outline-from-line`/`--doc-version` 归属）
- `tests/unit/cliInternals.test.ts`：新建 18 条（`composeOutput` 单换行、`total_hits` 形态错误、诊断经 `CliRun` 返回、分词器默认值）
- `tests/integration/cli-actions.test.ts`：+9 条（EPIPE、`-o` 自覆盖、notice 选择性转发、续读指引可执行）

### 7.8 独立审查第二轮：两条 P1

独立审查对 `6c65e21` 有条件放行，另报两条 P1，与机械预审的 13 条一并修进同一个 commit。

**P1-1（文档与事实相反）：CLI 遥测会写盘**

原文（AGENTS §2.2 与 DESIGN §6.2）写「CLI 本身同样无状态、零网络，`-o` 之外不落任何盘」。**这句是假的。**

实测（2026-11-14 20:53，`telemetry.enabled: true` 的临时假家目录）：

```
$ node dist/cli.js tests/fixtures/structured-3-levels.md
$ ls ~/.smartread/metrics/
20261114.jsonl   319 bytes
{"ts":1794660844452,"tool":"smart_read_outline","doc_version":"70b5b821fb29",
 "structure_level":"full","response_bytes":1132,"truncated":false,"cache_hit":false,
 "path":"D:\\...\\tests\\fixtures\\structured-3-levels.md","size_bytes":1299,
 "parse_ms":16.07,"presentation":"tree/markdown"}
```

根因：CLI 的 `createRuntime()` 是裸 `new Runtime()`，与 MCP 入口同款。`Runtime` 构造函数按 `policy.convenience.telemetryEnabled` 决定装不装落盘 sink（2026-10-06 缺陷 2b 按实例持有），CLI 因此继承了同一行为。

**处置：改措辞，不改行为。** 遥测写盘本身是裁定 13 已批准的既有例外（默认关、用户显式开启、只记元数据、写失败静默），CLI 沿用它是正确的；错的是文档说它不存在。新措辞：

> `-o` 之外 CLI 不新增落盘；遥测开启时沿用本条既有的本地遥测例外（同一份 `~/.smartread/metrics/`，同样默认关、用户配置开启、写失败静默）。

AGENTS §2.2 与 DESIGN §6.2 两处同改。不改代码的理由：关掉 CLI 的遥测会让同一台机器上 MCP 与 CLI 的观测面不一致，而遥测是旁路观察、关闭时行为不变的既定设计；要它关就是另一条裁定。

**P1-2（同根因，比机械预审第 4 条更严重）：三类 notice 必须落地**

机械预审第 4 条只说"notices 全丢"，独立审查指出具体哪三类会让**退出码 0 却交付了与请求不符的内容**：

| 场景 | MCP 会说的话 | 不说的后果 |
| :--- | :--- | :--- |
| `--start-from-line` 落进子节 | 「落点在子节 网关层 9-14，本节从开头返回」 | 用户以为从第 11 行开始，实际从第 5 行开始 |
| 坐标漂移（`--line 7` 而实际 5-20） | 报新范围 | 静默接受错误坐标 |
| `--content-offset` 已到节末 | 「已到末尾，无内容剩余」 | stdout 空 + 退出 0，与"本节本来就是空的"无法区分 |

**处置**：三类都走 stderr，stdout 仍只放 payload 文本。实测（2026-11-14 20:55，文件重定向采集）：

```
$ node dist/cli.js structured-3-levels.md --line 5 --start-from-line 11
stderr: smart-read: start_from_line=11 falls in child section "网关层" (lines 9-14), not in
        this section's direct content. This section was returned from its start; ...
exit 0

$ node dist/cli.js structured-3-levels.md "服务划分" --line 7
stderr: smart-read: The supplied coordinate (line 7) does not match this section's current
        coordinates (doc_version was not compared): "服务划分" now spans lines 5-20; content
        was read anyway
exit 0

$ node dist/cli.js structured-3-levels.md --line 5 --content-offset 99999
stderr: smart-read: Already at the end of this section; no content remains
stdout: (empty)
exit 0

$ node dist/cli.js structured-3-levels.md "服务划分"     # 成功且无异常
stderr: (empty)
exit 0
```

**踩坑记录**：测量时先用了 PowerShell 的 `2>&1 1>$null`，那会按重定向顺序把 stderr 先并入 stdout、再整体丢进 `$null`，看起来像"notice 没输出"。改用 `2>file 1>file` 分别采集后才看到真相。**这是测量伪影，不是缺陷**——in-process 调 `runCli` 也一直能看到那三条（`tests/unit/cliInternals.test.ts` 有断言）。记在这里是因为它差点让我误判为要改代码。

**P2-3（同批）：验收 7 的 section 断言依赖 fixture 属性**

原断言对 section 查 `{`、`}`、`"`，靠的是 `structured-3-levels.md` 正文恰好不含这些字符。换一份正文带 JSON 示例的合法 Markdown，CLI 行为完全正确却会误红。

**处置**：三个动作统一只查元数据字段名，不查内容字符；新增一条用例实跑正文含 `{"name": "demo", "children": [1, 2]}` 的文档，断言原样输出。同时把这个定界回写 DESIGN §8.1（AGENTS §4.1-6：改判须回改原小节）。

### 7.9 独立审查第三轮

复核确认 P1-1、P1-2、P2-3 已闭合。另发现 4 条，一条本轮修、三条记档。

**P2-B（本轮修）：`--outline-from-line` 缺 `--doc-version` 的退出码错了**

MCP 的 outline schema 对 `outline_from_line` 挂了 refine——续读必须同给 `doc_version`，缺了走 **-32602 用法错误**。CLI 直调 handler 绕过 zod，同样的输入落进 router 的「戳不符」分支，被当成**业务失败**：

```
$ node dist/cli.js many-1500.md --outline-from-line 5435
exit 1   ← 应为 2
stderr: The outline continuation cursor is invalid because doc_version does not match the
        current version ...        ← 归因也是错的：调用方根本没给戳
```

按 DESIGN §4「参数不合法 ⇒ 2」，这里应为 2。**修法**：在参数解析层加一条与 zod refine 等价的校验（`checkOutlineContinuation`），缺戳即按用法错误拒。不改 MCP 侧行为，不复制路由逻辑——只补 zod 那一层被绕过的东西。

修复后：

```
$ node dist/cli.js many-1500.md --outline-from-line 5435
exit 2
stderr: --outline-from-line requires --doc-version: an outline continuation must carry the
        stamp from the previous window (copy it verbatim), or the two windows could be torn
        across file versions

$ node dist/cli.js many-1500.md --outline-from-line 5435 --doc-version "083f046a927b"
exit 0   （带戳正常）
```

与「错戳 ⇒ 1」的区分保留：缺戳是用法错误（解析层拒），错戳是业务失败（router 的戳比对）。集成测试两条并存，钉住这个分界。

**P2-A（记档，不改代码）：notice 白名单的 `"truncated"` 太宽**

`NOTICE_MARKERS` 里的 `truncated` 会命中「标题元数据被截短」这类**纯说明性** notice（`Section title metadata was truncated with a visible suffix…`、`At least one outline title was truncated to 2000 code points…`）。它们不影响交付内容，转发只是给 stderr 添噪音。

现状可接受：噪音不改变退出码、不污染 stdout。**后续要收窄**——把 `truncated` 换成更具体的短语（如 `content truncated`、`outline truncated`、`children list truncated`），或改成「排除 `metadata was truncated` / `title was truncated`」的黑名单。这条与 §7.3 的白名单设计同源：选择性转发的前提是关键词足够具体。

**P3-C（记档，不改代码）：`-o=` 空值的文案带空路径**

`smart-read x.md -o=` 会走 `writeFile("")`，失败后 stderr 印 `cannot write : ENOENT…`（冒号后为空）。行为正确（退出码 2、不写任何东西），只是文案里那个空路径不好看。属文案瑕疵，不影响判据。

**P3-D（记档，不改代码）：相对路径退回 cwd 的锚定 notice 未转发**

裁定 29 要求「客户端不支持 roots 时，相对路径按服务端 cwd 解析，并在 notices 声明解析结果」。CLI 没有 roots 上下文（`cwdAnchor` 不追加这条 notice），且白名单也不含 `Relative path resolved against the server working directory`。CLI 场景下 cwd 就是用户自己的 shell 目录，这条声明的信息量远低于 MCP（服务端 cwd 用户看不见），故不转发可接受。与 P2-A 同族：都是白名单粒度问题，将来一起收窄/补充。

## 八、未验项

- **独立对抗审查**（DESIGN §八 第 11 条）：**已闭合**。两轮独立审查均已完成，结论与闭合证据见 §九。此项原记「正式 CR 未做」，已随 `fa1d886` / `c487179` 收口。
- **Windows 之外的三平台**：本机只验了 Windows（Node v24.19.0）。路径分隔符与 `-o` 写盘在 POSIX 上的行为按代码推断应一致（`displayPath` 只在 win32 转正斜杠），但**未实测**——本条如实保留。
- **超大文档下的 `-o` 行为**：样本最大 34 行（另有一份 1500 节 / 6002 行的临时文档用于触发 outline 截断）。单节超 `sectionByteBudget` 的截断路径有测试覆盖，但 2 MiB 上限附近的端到端未跑。
- **jieba 已安装环境下的延迟加载收益**：本机装了 `@node-rs/jieba`，无法用"回退警告消失"观察 section 是否跳过加载。测试改为钉 `Runtime` 默认分词器是 ICU（`rt.tagTokenizer.name === "icu"`）这一前提，未做真实耗时对照。
- **CLI 遥测写盘的既有行为未纳入自动化测试**：P1-1 只改文档措辞，行为不变。`tests/unit/telemetry.test.ts` 覆盖的是 MCP 侧 sink，CLI 侧没有单独的写盘用例——它与 MCP 共用同一个 `Runtime` 构造，判据同源。

## 九、审查收口（2026-11-14）

### 9.1 两轮审查结论

**第一轮：机械预审 + 独立审查（对 `6c65e21`）。**

- 机械预审报 13 条（P1-1 输出全等、P2-2 旗标当值、P2-3 原型链、P2-4 notices 全丢、P2-5 EPIPE、P2-6 `-o` 自覆盖、P2-7 诊断直写流与分词器急加载、P3-8 lock 文件 bin、P3-9 esbuild 头注、P3-10 release 自检、P3-11 `total_hits` 形态、P3-12 嵌套三元、P3-13 续读指引不可执行）。
- 独立审查结论是**有条件放行**，另报 2 条 P1（P1-1 遥测措辞与事实相反、P1-2 三类 notice 未落 stderr）与 P2-3（验收断言依赖 fixture 属性）。
- 全部修进 `fa1d886`（amend 并入原 `c3538c1`），细节见 §七。同批另修 EPIPE、`-o` 自覆盖、原型链、旗标当值、`total_hits` 形态、release 自检，并新增 `--outline-from-line` 与 `--doc-version` 两个旗标。

**第二轮：独立审查复核（对 `fa1d886`）。**

- **结论：放行。** P1-1、P1-2、P2-3 三条均判闭合。
- 新发现 4 条，处置见 9.2 与 9.3。

### 9.2 P1 两条的闭合证据

**P1-1（遥测措辞与事实对齐）——闭合。**

错的是文档说"CLI 不落盘"，不是代码行为。AGENTS §2.2 与 DESIGN §六-3 两处措辞已改成「`-o` 之外 CLI 不新增落盘；遥测开启时沿用本条既有的本地遥测例外」，并附实测证据（§7.8 那条 `~/.smartread/metrics/20261114.jsonl`）。全文复检 `grep -rn "不落任何盘"` 只剩两处引用"原文曾这么写"的订正说明，无残留现行口径。

**P1-2（三类 notice 落 stderr）——闭合。**

三类「退出码 0 但交付与请求不符」的场景，各自有集成测试钉住 stderr 内容：`start_from_line` 落进子节、坐标漂移报新范围、`content_offset` 已到节末。同时有反向用例钉住"成功且无异常时 stderr 为空"（`cli-actions.test.ts` 审查返修组 #4 三条）。`main.ts:79` 的 `NOTICE_MARKERS` 白名单是这批的落地形态。

**P2-3（验收断言改为只查字段名）——闭合。**

`cli-actions.test.ts:186` 的「验收 7」组三个动作统一只查元数据字段名，不再查 `{` `}` `"`；并新增一条用例实跑正文带 `{"name": "demo", "children": [1, 2]}` 的合法 Markdown，断言原样输出。定界已回写 DESIGN §8.1（`b2bdd45` 之后的那次审查返修）。

### 9.3 P2-B 修复与三条记档

**P2-B（`c487179` 修）：续读缺戳的退出码。**

`--outline-from-line` 缺 `--doc-version` 原被 router 的戳比对分支接住，报业务失败退出 1；而 MCP 侧 zod refine 对这种输入是 -32602 用法错误。CLI 直调 handler 绕过 zod，故在参数解析层补 `checkOutlineContinuation`（`src/cli/args.ts:282`）等价校验：**缺戳按用法错误退出 2，错戳仍走 router 退出 1**。两条集成测试并存钉住这个分界。修法只补被绕过的那层校验，不改 MCP 侧行为，不复制路由逻辑。

**三条记档待后续（本轮不改代码）：**

| # | 问题 | 为何可暂不动 |
| :--- | :--- | :--- |
| P2-A | `NOTICE_MARKERS` 的 `truncated` 过宽，会命中「标题元数据被截短」这类纯说明性 notice | 只给 stderr 添噪音，不改退出码、不污染 stdout。后续换成更具体短语（`content truncated` 等）或加黑名单 |
| P3-C | `-o=` 空值失败后 stderr 印 `cannot write : ENOENT`，冒号后为空 | 行为正确（退出码 2、不写任何东西），纯文案瑕疵 |
| P3-D | 相对路径退回 cwd 的锚定 notice 未转发（白名单不含） | CLI 的 cwd 就是用户自己的 shell 目录，这条声明的信息量远低于 MCP，不转发可接受 |

P2-A 与 P3-D 同族：都是白名单粒度问题，将来一起收窄/补充。

### 9.4 收口时的现场核验

- `git log --oneline 3e9f129..c487179`：`3e9f129` 设计 → `b2bdd45` 输出契约细化 → `6c65e21` 实现 → `fa1d886` 两轮审查返修 → `c487179` P2-B。
- CLI 测试套件（`tests/unit/cliArgs.test.ts`、`tests/unit/cliInternals.test.ts`、`tests/integration/cli-actions.test.ts`、`tests/integration/cli-bytes.test.ts`）全绿。
- `npm run check:fast` 全绿。
- 测试总数不写进文档（易腐值零抄写），现查跑 `npx vitest run`。

## 十、第三轮审查（跨模型 Kimi，2026-11-16）：P0 数据损失

前两轮审查都是同族模型，这轮换成 Kimi 判**不放行**，报了 1 个 P0 + 1 个 P1 + 1 个 P2。P0 是数据损失，前两轮都没看出来。

### 10.1 P0：`-o` 经硬链接覆盖源文件（数据损失）

> **结局说明**：本节记的是**加固方案**（比 `dev+ino`）。该方案最终**未交付**——用户在同一天改判彻底移除 `-o`，问题随写路径一起消失。最终形态见 §十一，改判理由见 §10.4。

**问题**：`-o` 的自覆盖检查只比路径，不比物理身份。

`src/cli/main.ts` 原用 `identityKey()` 比较输入与输出——那个函数做的是「规范化路径 + 拆符号链接 + Windows 大小写/斜杠归一」。硬链接是**同一 inode 的两个目录项**：路径完全不同、符号链接也不是，它一个都看不见。

**实测复现**（2026-11-16 12:35，`dist` 当次构建）：

```
$ cp tests/fixtures/structured-3-levels.md tests/.tmp/p0/source.md
$ node -e "require('node:fs').linkSync('tests/.tmp/p0/source.md','tests/.tmp/p0/alias.md')"
$ Get-FileHash tests/.tmp/p0/source.md -Algorithm SHA256
7631F408FA54696891FA6B5FA312F39B218B4D7D976E93CB881E5104D8EE091F   ← 1299 字节的完整文档

$ node dist/cli.js tests/.tmp/p0/source.md "服务划分" -o tests/.tmp/p0/alias.md
exit 0                       ← 静默成功
$ Get-FileHash tests/.tmp/p0/source.md -Algorithm SHA256
9A767BBDBAB76CD6EF267343F4C3FCADE49A5CAD6BF245D0EDA2310C17FE5289   ← 源文档被改成只剩该节正文
```

源 Markdown 永久丢失——这是 CLI 唯一的破坏性失败路径，且退出码 0、stderr 无任何提示。

**修法**：`samePhysicalFile()` 两级判定。

> **（未交付）** 以下是当时的加固方案，最终被「移除 `-o`」取代，见 §十一。

1. **物理身份优先**：输出**已存在**时，对输入与输出各做 `stat`，比较 `dev + ino`。同 inode 即同一物理文件，不论路径怎么拼。
2. **路径比较兜底**：输出不存在，或任一侧 `ino` 为 0 时，退回 `identityKey`。

**为什么要留 ino 为 0 的兜底**：Windows 上部分卷（exFAT、某些网络盘）报不出文件索引，`ino` 恒为 0。此时 `dev+ino` 会退化成 `dev+0`，两个**不同**文件被误判成同一个——那是把"拒绝写入"扩大到误伤正常写入。故两侧 `ino` 都非零才采信物理身份。这与 `pathIdentity.identityFromStat` 的既有退化方向一致：宁可慢，不可错。

**修复后实测**（同一次构建）：

```
$ Get-FileHash tests/.tmp/p0/source.md -Algorithm SHA256   （写入前）
7631F408FA54696891FA6B5FA312F39B218B4D7D976E93CB881E5104D8EE091F

$ node dist/cli.js tests/.tmp/p0/source.md "服务划分" -o tests/.tmp/p0/alias.md
exit 2
stderr: refusing to overwrite the source document: -o tests/.tmp/p0/alias.md is the file being
        read (same file, possibly via a hard link). Write to a different path

$ Get-FileHash tests/.tmp/p0/source.md -Algorithm SHA256   （写入后）
7631F408FA54696891FA6B5FA312F39B218B4D7D976E93CB881E5104D8EE091F   ← 逐字节不变
$ (Get-Item tests/.tmp/p0/source.md).Length
1299                                                      ← 长度不变

$ node dist/cli.js tests/.tmp/p0/source.md "服务划分" -o tests/.tmp/p0/out.md
exit 0   out.md = 132 字节                              ← 正常写入未受影响
```

集成测试 `#P0 -o 经硬链接指向源文件 ⇒ 拒绝，退出码 2，源文件哈希不变` 用 `linkSync` 真造硬链接，断言退出码 2 + sha256 前后相同 + 别名侧也原封不动。平台不支持硬链接时 `console.warn` 跳过并说明，不让"跑不了"伪装成"通过"——本机实跑通过，未被跳过。

### 10.2 P1：空 `--doc-version=` 绕过 MCP 的非空校验

**问题**：CLI 只判 `undefined`，不判空串。MCP 对空串一律 -32602（`z.string().min(1)`），**与是否续读无关**。

**实测复现**（2026-11-16 12:36）：

```
$ node dist/cli.js structured-3-levels.md --doc-version=
exit 0   ← 静默成功，MCP 会拒

$ node dist/cli.js structured-3-levels.md --outline-from-line 2 --doc-version=
exit 1
stderr: The outline continuation cursor is invalid because doc_version does not match the
        current version ...     ← 把"没给戳"说成"戳错了"
```

两种形态都错：第一种该拒没拒；第二种归因错误——空串不是"戳与版本不符"，是"戳是空的"。

**修法**：`checkDocVersionNonEmpty()` 在解析层判空串，按用法错误拒（退出 2），**先于**续读的成对校验。顺序有意义：空值比缺失更具体，且先拦下它才不会落进 router 的戳比对被误报成"不符"。

**修复后实测**：

```
$ node dist/cli.js structured-3-levels.md --doc-version=
exit 2
stderr: --doc-version must not be empty: pass the real stamp from the previous response
        verbatim, or omit the option entirely

$ node dist/cli.js structured-3-levels.md --outline-from-line 2 --doc-version=
exit 2
stderr: --doc-version must not be empty: ...（不再出现 "does not match"）

$ node dist/cli.js structured-3-levels.md --doc-version=083f046a927b
exit 0   ← 真实戳仍正常

$ node dist/cli.js many-1500.md --outline-from-line 5435 --doc-version "083f046a927b"
exit 0   ← 续读仍正常
```

四条集成/单元测试钉住：空串不续读 ⇒ 2、空串续读 ⇒ 2 且不含 "does not match"、真实戳 ⇒ 0、只给戳不给游标 ⇒ 0。

### 10.3 P2：EPIPE 测试名不副实（空保险）

**问题**：`tests/integration/cli-actions.test.ts` 里名为 `| head -1` 的用例其实只普通跑了一遍。`runCliProcess` 走 `execFile`，它会把 stdout **全部读完**才回调——子进程永远遇不到下游提前关闭，EPIPE 分支一次都没进过。那是冒烟，不是 EPIPE 覆盖。

**修法**：新增 `runCliWithEarlyStdoutClose()`（`tests/helpers/cli.ts`），自己持有子进程 stdout 流，读到第一块就 `stdout.destroy()`，真让写端下一次 write 撞 EPIPE。断言：

- `firstLine.length > 0`——管道真的通着，不是空跑；
- `code === 0`——EPIPE 被吞掉，安静收工；
- stderr 不含 `EPIPE`、`Unhandled`，也不匹配异常栈形态。

helper 同时尽力观测写端是否真报过 EPIPE（`sawBrokenPipe`），但不作硬断言——输出小到一次 write 就写完时，进程可能在销毁前已结束，那不算失败。

### 10.4 本轮结局：P0 的修法被推翻，改为移除 `-o`

上面 §10.1 记的是当时的加固方案（`samePhysicalFile` 比 `dev+ino`）。**该方案最终没有交付。** 用户在同一天改判：彻底去掉 CLI 的 `-o`。理由正是这轮 P0 暴露的结构性问题——

> CLI 由模型经 shell 调用，模型想写文件用 `>` 重定向即可，我们拦不住它的 shell；保留自己写文件的 `-o` 只是增加攻击面，换不来真正安全。

这个判断比加固更根本：`dev+ino` 比较能挡住硬链接，但挡不住下一种没想到的别名形态（junction、挂载点、UNC 变体…）。只要 CLI 持有写路径，就得不断枚举"什么算同一个文件"；把写路径整个去掉，问题消失。故 `samePhysicalFile`、`emit` 的写分支、「拒绝覆盖源文件」守卫全部删除，最终形态见 §十一。

## 十一、移除 `-o`：CLI 改为纯只读输出（2026-11-16 用户拍板）

### 11.1 改判内容

CLI 只往 stdout 输出，诊断走 stderr。要存文件由调用方的 shell 重定向完成：

```bash
smart-read docs/a.md "Setup" > out.md
```

`-o` 及配套的一切实现整体删除。传 `-o` 现在是**未知旗标 ⇒ 退出码 2**。

### 11.2 删掉的东西

| 位置 | 删除内容 |
| :--- | :--- |
| `src/cli/args.ts` | `-o` 的旗标映射（`FLAG_TO_KEY` / `KEY_TO_FLAG`）、`FlagKey` 的 `"output"`、`STRING_FLAGS` 里的 `output`、`CliOptions` 三个分支的 `outputPath`、三个 `build*` 函数的 `outputPath` 形参与赋值、`strayFlag` 里的 `output` 豁免、`USAGE` 里的 `[-o PATH]` |
| `src/cli/main.ts` | `emit()` 的写文件分支、`samePhysicalFile()`（含 `dev+ino` 比较与硬链接守卫）、`writeFile` / `stat` / `resolve` / `identityKey` / `displayPath` 五个只服务 `-o` 的 import、三个 runner 的 `outputPath` 字段 |
| `tests/` | 「验收 3」整组（`-o` 写文件四条）、`-o` 自覆盖两条、硬链接 P0 一条、`-o` 三个动作都认、`-o --limit` 缺值、`-o=-weird.md` 逃生门、`-o=a=b.md` 等号值 |

`pathIdentity.identityKey` **保留不动**——它不是只为 `-o` 服务的：`identityFromStat` 在 `ino === 0n` 的卷上仍要退化回它，`tests/integration/doc-identity.test.ts` 也直接测它。CLI 只是不再引用它。

### 11.3 保留的

- **退出码 0/1/2 三档不变**，只去掉「`-o` 写入失败」这一类（CLI 不写文件，这类失败不存在了）。
- **stdout 只放内容、诊断走 stderr** 不变。
- **空 `--doc-version=` 按用法错误退出 2** 不变（§10.2 的修复与 `-o` 无关，继续生效）。
- **EPIPE 处理**不变（§10.3 的 `runCliWithEarlyStdoutClose`）。
- 遥测例外不变（§7.8）。

### 11.4 移除后实测（2026-11-16 12:52，真实构建 `dist/cli.js`）

```
$ node dist/cli.js structured-3-levels.md
# 架构总览 {1-24 2 1005} [系统, 通过, 数据, 采用, 三层]
## 服务划分 {5-20 2 674} [业务, 负责, 一个, 一律, 单一]
...                                                  ← 三个动作 stdout 正常
exit 0

$ node dist/cli.js structured-3-levels.md "服务划分" -o out.md
exit 2
stderr: unknown option: -o
usage: smart-read <file.md> [heading] [--line N] [--search QUERY]
                  [--depth N] [--content-offset N] [--start-from-line N]
                  ...                                  ← 用法块里已无 [-o PATH]

$ node dist/cli.js structured-3-levels.md --doc-version=
exit 2
stderr: --doc-version must not be empty: ...

$ node dist/cli.js structured-3-levels.md --outline-from-line 2 --doc-version=
exit 2
stderr: --doc-version must not be empty: ...（不出现 "does not match"）
```

shell 重定向等价性由测试钉住：取 stdout 全部字节写入文件，断言与不带重定向时逐字节相同；另有一条断言跑完三个动作后临时目录**没有新增任何文件**。

### 11.5 新增/替换的测试

| 测试 | 断言 |
| :--- | :--- |
| `-o 已移除：三个动作上都是未知旗标` | outline / section / search 各传 `-o` 都退出 2，stderr 含 `unknown option: -o` |
| `-o= 形态同样按未知旗标拒` | `-o=out.md` 也拒（连等号救不回来） |
| `传 -o ⇒ unknown option，退出码 2，stdout 为空` | 且 stderr 不含 `[-o PATH]`（用法块已清理） |
| `shell 重定向等价物：stdout 本身就是可直接落盘的完整内容` | 写入文件后与 stdout 逐字节相同 |
| `CLI 不产生任何文件` | 跑完三个动作后临时目录文件数不变 |

## 十二、移除 `-o` 改纯只读（2026-11-16）

- **起因**：跨模型审查（Kimi）发现 CLI 的 `-o` 可经硬链接静默覆盖源文件，判为 P0 数据损失；实测哈希变化、源文件被改。
- **决策**：彻底移除 `-o`，CLI 只往 stdout 输出，要存文件由调用方用 shell 重定向（`smart-read doc.md "Setup" > out.md`）。用户判断：模型本来就是经 shell 调用 CLI，想写文件自己就能用 `>`，CLI 再自带一个写文件入口只增加攻击面、换不来真正的安全。
- **落地**：
  - `303abd4` 删除 `-o` 的全部实现与写文件代码，`-o` 改为未知旗标 ⇒ 退出码 2。
  - `8907dd3` 清理残留注释；把「shell 重定向等价」测试改为 fd 直传文件真跑；把「不产生文件」测试改为递归快照 + 哈希断言。
- **复核**：Kimi 跨模型复核放行，无 P0/P1；提 3 条 P2，已全部修复（细节见 §十、§十一 两轮记录）。
- **结论**：CLI 与 MCP server 均不落盘（本地遥测例外不变，见 §7.8）。

## 十三、2026-11-18 对齐补两参 + 漂移守卫

- **起因**：MCP 侧后续新增了 `smart_read_outline` 的 `include_hints`（20261117 教学样例开关）与 `smart_read_search` 的 `rank`（20261118 检索增强）两个入参，CLI 没跟上——CLI 缺 `--include-hints` 与 `--rank`，违反「参数与 MCP 入参一致」的对齐口径。
- **落地**（只补 CLI 参数解析 + 透传 + 守卫测试，MCP 侧、工具集、参数、响应、业务逻辑一字未改）：
  - `src/cli/args.ts`：`FlagKey` / `FLAG_TO_KEY` / `KEY_TO_FLAG` / `USAGE` 增 `--include-hints`（布尔，进 `BOOLEAN_FLAGS`）与 `--rank`（取值，进 `STRING_FLAGS`、`ALLOWED_FLAGS.search`）；`CliOptions` 的 outline 分支加 `includeHints?`、search 分支加 `rank?: "bm25" | "structure"`；`readRank` 按 MCP 的 `z.enum(["bm25","structure"])` 严格校验，非法值按用法错误退出 2 并印用户打的 `--rank`。
  - `src/cli/main.ts`：`runOutline` 把 `includeHints` 透传为 `include_hints`，`runSearch` 把 `rank` 透传为 `rank`。
  - `tests/integration/cli-mcp-parity.test.ts`（新）：漂移守卫。走 `InMemoryTransport` + `tools/list` 取三工具 `properties`，声明 MCP 入参→CLI 形态映射（`path`/`heading` 位置参数、`query`→`--search`、`section_line`→`--line`，其余同名 `--kebab-case`）；断言 ①每个工具的每个 property 都有映射、且映射无多余键；②每个非位置旗标都能被 `parseArgs` 接受。
  - `tests/unit/cliArgs.test.ts`：补 `--include-hints` 布尔开关与 `--rank` 取值旗标的解析/拒绝面（非法值、缺值、重复、跨动作）。
  - `tests/integration/cli-actions.test.ts`：补两参端到端——`--include-hints` 与 MCP `include_hints=true` 的 outline 文本逐字节一致且不改变 stdout 目录；`--rank structure` 与 MCP `rank=structure` 逐字节一致，并用「深节在前、浅节在后」的正则用例证明 structure 顺序（按节深度）与 bm25 顺序（按行号）确实不同。
- **漂移守卫实测**（2026-11-18）：把 `--rank` 从 `FLAG_TO_KEY` 临时删掉后跑 `cli-mcp-parity.test.ts`，②号断言变红并报 `入参 "rank"→"--rank" 的 CLI 未认该旗标（parseArgs 拒绝）：unknown option: --rank`；恢复后全绿。证明守卫能拦住「MCP 有参而 CLI 没实现」的漂移。
- **检查**：`npx vitest run`（cli 相关 + `cli-mcp-parity`）全绿；`npm run check`、`npm run check:full` 全绿。
