# IMPL：配套 CLI（与 MCP 能力对齐）

> 日期：2026-11-14 · 对应 DESIGN：[20261114_DESIGN_配套CLI与MCP能力对齐](../design/20261114_DESIGN_配套CLI与MCP能力对齐.md)（定稿 `b2bdd45`）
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
| 11 | 独立对抗审查 | 本棒未做，留给审查会话 |

### 3.1 验收 7 与验收 8 的字面冲突及处置

验收 7 要求 stdout 禁止出现 `{`、`}`、`"`；验收 8 要求 outline 的 stdout 等于 `payload.structure.outline`。而目录行天然带 `{起-止 子节数 规模}` 尾注、锚点行天然带 `{起-止}`——**两条字面冲突**。

按 DESIGN §4.2/§4.4「原样保留尾注与锚点行形态」的明确拍板，取验收 8 优先：验收 7 对 outline 与 search 只查**元数据字段名**（`structure_level`、`doc_version`、`payload_bytes`、`next_actions_hint`、`notices`、`structure_quality`、`file_meta`、`breadcrumb`、`children`），不查花括号与引号；对 section（纯正文）查全套。

这不是放宽标准。验收 7 的立意是"不输出 JSON 信封与元数据"，而那对花括号是 MCP 内容本体的一部分，剥掉它就是重新设计格式——恰好是验收 8 要防的。

## 四、省 token 实测

**对照口径：MCP 响应的 `payload_bytes`，不是整份响应**（验收 9 要求写清）。`payload_bytes` 只量 `JSON.stringify(payload)` 的 UTF-8 字节，不含 `structure_level`、`doc_version`、`next_actions_hint`、`notices` 这些信封字段——那是更保守、对 CLI 更有利的基线。拿整份响应比会夸大结论，故不采用。

**测量时间**：2026-11-14 20:19（工作区含本次全部改动，未提交；`dist` 由当次 `npm run build` 产出）。
**样本**：`tests/fixtures/structured-3-levels.md`（34 行、3 层标题）。

| 动作 | CLI stdout 字节 | MCP `payload_bytes` | MCP 整份响应字节 |
| :--- | ---: | ---: | ---: |
| outline | 480 | 1132 | 1733 |
| section（标题「服务划分」） | 132 | 874 | 1638 |
| search（「网关」） | 664 | 811 | 1073 |

三档全部满足 `CLI stdout < payload_bytes`。差距的来源是信封与元数据：outline 的 payload 里 `file_meta`、`reading_guide`、`doc_meta` 与目录文本同处一份 JSON；section 的 payload 含 `children`、`breadcrumb`、`section_path`、`section_id`、`direct_bytes`/`subtree_bytes` 等导航字段，而 CLI 只印正文。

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

## 七、未验项

- **独立对抗审查**（DESIGN §八 第 11 条）：按 AGENTS.md §3 文档流转，CR 须由实现者之外的独立会话执行。本棒未做。
- **Windows 之外的三平台**：本机只验了 Windows（Node v24.19.0）。路径分隔符与 `-o` 写盘在 POSIX 上的行为按代码推断应一致（`displayPath` 只在 win32 转正斜杠），但未实测。
- **超大文档下的 `-o` 行为**：样本最大 34 行。单节超 `sectionByteBudget` 的截断路径有测试覆盖（stderr 报续读 offset），但 2 MB 上限附近的端到端未跑。
