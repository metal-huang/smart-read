# SmartRead

[![CI](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml/badge.svg)](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/smart-read)](https://www.npmjs.com/package/smart-read)
[![node](https://img.shields.io/node/v/smart-read)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/smart-read)](https://github.com/metal-huang/smart-read/blob/main/LICENSE)
[![Glama](https://img.shields.io/badge/Glama-MCP%20Server-5c6bc0)](https://glama.ai/mcp/servers/metal-huang/smart-read)

[English](https://github.com/metal-huang/smart-read/blob/main/README.md) · 中文

面向 AI Agent 与终端的 Markdown 分节阅读工具（统一命令 `smart-read`，同时承接终端 CLI 与 MCP stdio 服务）。面对长 Markdown 文档，先拿一份带源行号、体积和补充线索词的目录，再只取出需要的章节或先搜定位再下钻，避免把整篇文档塞进上下文。

读取时直接按文档标题树现切（反向 RAG）：无向量库、无网络请求、无落盘缓存（解析缓存仅存进程内存），分发产物将两个入口各自打成单文件 bundle（`dist/cli.js` 与 `dist/index.js`），零运行时依赖。

## 效果示例

```bash
# 1. 先看目录：每行带 {起-止行号 子节数 字节数} 与正文补充关键词 [tags]
$ smart-read docs/guide.md
# Deployment Guide {1-410 5 28200} [rollback, staging, env]
## 1. Prerequisites {9-45 0 1420} [node, token]
## 2. Database Migration {46-180 2 9850} [schema, lock, backup]
### 2.1 Zero-Downtime Rollout {82-140 0 4120} [dual-write, backfill]

# 2. 只取需要的那一节（按标题或行号）
$ smart-read docs/guide.md "### 2.1 Zero-Downtime Rollout"
$ smart-read docs/guide.md --line 82

# 3. 定位关键词，再按命中行号下钻
$ smart-read docs/guide.md --search "dual-write"
```

## 安装与接入

需要 **Node ≥ 20**。

**Claude Code（经 `npx` 一条命令接入 MCP）：**

```bash
claude mcp add smartread --scope user -- npx -y smart-read serve
```

**通用 MCP 客户端（`.mcp.json` / Claude Desktop 等）：**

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

**终端 CLI 全局安装：**

```bash
npm install -g smart-read
smart-read docs/guide.md                  # 查看目录
smart-read docs/guide.md "章节标题"        # 按标题读该节
smart-read docs/guide.md --line 120       # 读第 120 行所在节
smart-read docs/guide.md --search "关键词" # 搜索定位
smart-read docs/guide.md "章节标题" > out.md
```

**Agent Skill（免常驻 MCP schema 开销，按需经终端调用）：** 安装仓内配套的 [skills/smart-read/SKILL.md](https://github.com/metal-huang/smart-read/blob/main/skills/smart-read/SKILL.md)：

```bash
npx skills add metal-huang/smart-read
```

<details>
<summary>从源码本地运行</summary>

```bash
git clone https://github.com/metal-huang/smart-read.git
cd smart-read
pnpm install && pnpm run build
```

在 MCP 客户端配置中指向 `node "<repo>/dist/cli.js" serve`（兼容 `node "<repo>/dist/index.js"`）。改动 `src/` 后须重新执行 `pnpm run build`。

</details>

## 三个动作

CLI 与 MCP 共用同一套解析与渲染代码，同一文件同一节的正文文本与 MCP payload 一致（CLI 末尾无换行时会补一个 `\n`）；完整参数表与响应字段见 [三工具完整契约](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#tool-contract)。

| 动作 | CLI | MCP 工具 | 职责与核心能力 |
| :--- | :--- | :--- | :--- |
| 取目录 | `smart-read file.md` | `smart_read_outline` | 返回标题树、`{起-止 子节数 字节数}`、正文 `[tags]`、frontmatter 标量字段与盈亏节数建议（`reading_guide`） |
| 读章节 | `smart-read file.md "标题"` 或 `--line N` | `smart_read_section` | 只取目标节正文，附面包屑与直接子节清单；超预算时优先在段落边界切分（无段间隔时按码点硬切）并回带续读游标 |
| 搜定位 | `smart-read file.md --search "词"` | `smart_read_search` | 单文档 grep 式定位，按相关度返回 `行号 方式: 原文` 与所属节锚点，命中行号可直接下钻 |

## 方案对比与实测节省

SmartRead 与整文件读取、`grep`/`rg`、向量 RAG 各自覆盖不同场景，互补而非替代：

| 方案 | 范围与索引 | 上下文开销 | 结构感知 | 文件改动防漂移 | 最适合的场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **整文件直读**（`Read` / `cat`） | 单文件，零准备 | 每次吃入 100% 全文 | 整文进窗，无目录地图 | 始终读当前磁盘 | 短文档（`< 200` 行且 `< 8` KB）、全文翻译、逐字校对 |
| **`grep` / `rg` + 行切片** | 跨文件，零索引 | 精确词低；高频词易刷屏 | 仅行级（可能拦腰切断段落/章节） | 无（文件改动后行号静默偏移） | 跨仓字面/正则查找、超大文本流极速检索 |
| **向量 RAG** | 多文档，向量库 + 嵌入模型 | Top-K 固定切片 | 写入时固化切片（易拆散论证，无实时目录） | 文件修改后须重建索引 | 大规模多文档语义/同义检索 |
| **SmartRead**（`smart-read`） | 单篇 Markdown，零库/零落盘缓存 | 目录地图 + 仅取所需章节（整响应 ≤ 40 KB） | 实时标题树、`[tags]`、面包屑、段落边界续读 | CAS `doc_version` 版本戳，改动即报错防读脏 | AI Agent 与终端阅读长 Markdown（`≥ 200` 行或 `≥ 8` KB） |

**实测字节节省**（SmartRead 统一以精确 UTF-8 字节计量，不依赖特定模型的 token 估算；完整基准表与复现方法见 [性能基准与实测数据](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#benchmarks)）：

- **1.24 MB 结构化长文大纲**（`bench/corpus/structured-chapters.md`，全文 `1,239,972` 字节 / `1,040` 节，`pnpm run bench:perf` 实测）：完整折叠骨架目录仅 **9,339 字节**（占全文 **0.75%**，缩减 **99.25%**；完整 MCP 信封 `JSON.stringify(envelope)` 为 **11,446 字节** / **0.92%**），1 窗交付完毕。
- **无标题 600 段长散文**（`bench/corpus/flat-prose.md`，全文 `154,820` 字节，`pnpm run bench:perf` 实测）：自动降级后的段落组大纲仅 **715 字节**（19 组、1 窗交付，占全文 **0.46%**）。
- **仓外真实文档三组问答历史评测实录**（`bench/eval/run.ts --corpus-root=<目录>`，3 份仓外真实文档 / 9 道题，见仓内历史评测实录）：SmartRead 公共总字节 **103,597 字节**，相比整文件直读 **401,084 字节** 节省 **74.2%**；即使把每次冷启动单独计入的 MCP `tools/list` 与 `instructions` 固定注入开销算上，总计 **195,694 字节**，仍比整读节省 **51.2%**（长会话中 schema 仅握手付一次，CLI Agent Skill 则零常驻 schema 开销）。同 9 题真实 Claude Code 冷启动实测（需本机安装 Claude CLI）中，**9/9** 全部答对（发起 section 的 8 题 **8/8** 首次即命中证据，另 1 题仅靠 search 即拿足证据）。

## 核心机制与渐进式参考

每一项底层规则都已拆入 `docs/reference.zh-CN.md`，按主题直达对应细则：

- **目录地图与线索降噪**：一行一节，保留源标题原文不美化；正文 `[tags]` 自动统计代码块占比（≥ 0.8 剔除，无需语言词表）；同一父节下的同名节从第 2 个起自动加 ` (n)` 显示序号以便唯一定位；超 80 节自动折叠骨架；无标题文档自动降级为段落组（`paragraphs`）不报错。→ [目录行格式与线索规则](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#outline-format)
- **按节下钻与防漂移**：标题与起始行号至少给一个即可定位（直接整行照抄目录也能剥尾匹配）；MCP 侧用 `doc_version` CAS 版本戳防文件改动后读脏（也支持显式 `"unverified"` 跳过比对并回带真实戳）；超长平铺节截断时自动附带 `paragraph_map` 段落线索菜单，支持 `start_from_line` 中途跳段。→ [章节下钻、版本戳与分页续读](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#section-drilldown)
- **搜索语法与排序**：BM25 主层（中文 bigram + CJK 单字）+ 零命中英文拼写兜底；查询支持 `+必需`、`-排除`、`title:`/`body:`/`tag:` 字段限定、`/pattern/flags` 逐行正则（带静态回溯护栏）、`case_sensitive` 大小写精确匹配与 `rank=structure` 结构加权；`[frontmatter]` 与 `[preamble]` 散行同样可搜可下钻。→ [查询语法、正则护栏与排序](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#search-syntax)
- **CLI 与 MCP 边界**：CLI 剥除 JSON 外壳直出纯文本、退出码区分 `0` 成功 / `1` 查无 / `2` 用法错误，诊断仅走 stderr，方便接 `grep`/`head`/`wc`；不修改文档、不写结果文件（需要落盘由调用方用 shell 重定向；默认关闭的可选本地遥测显式开启时仅写本地指标日志）。→ [CLI 与 MCP 对照](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#dual-interface)
- **真实字节预算与硬限制**：仅收 `.md` / `.markdown`（魔数嗅探拦伪装二进制），单文件默认 ≤ 2 MiB（`stat` 预拦；可通过安全字段 `maxFileSizeBytes` 配置正整数上限，非法值 fail-closed）；整响应 ≤ 40 KB，单节内容按 18000 UTF-8 字节与 6000 Unicode 码点双闸切分，不靠 token 估算；内存解析缓存 5 分钟 TTL + 64 MiB 上限。→ [硬限制与默认预算表](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#budgets-and-limits)
- **编码解码与安全配置**：零依赖按顺序嗅探 UTF-8/UTF-16 BOM → 严格 UTF-8 → 默认 GB18030 解码（UTF-32 明确拒读，不会返回乱码）；通过 `~/.smartread/config.json` 配置 fail-closed 目录白名单 `allowedDirs`、可选 `chardet`/`@node-rs/jieba` 探测、本地元数据遥测与实验性开关（无配置文件时默认全放行）。→ [配置文件、编码支持与开关](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#config-and-encoding)

## 适用时机与读取分工

- **优先用 SmartRead**：≥ 200 行或 ≥ 8 KB（或规模未知）的 Markdown 文档。
- **直接用内置读文件工具**：已知同时满足 `< 200 行且 < 8 KB` 的短文档、非 Markdown 文件、或需要逐字全文的任务（全文翻译、逐行校对、逐字审计）。
- **Agent 分工建议**：一次性消化大文档时，派独立子代理渐进读取并在最终报告中附原文引用与真实行号，主会话只收报告；交互式讨论时，主会话按追问逐轮下钻。

## 参考文档与开发

- **[完整参考手册（中文）](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md)** · **[Full Reference (English)](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md)**
- **[设计裁定总账](https://github.com/metal-huang/smart-read/blob/main/docs/tech/DECISIONS.md)** · **[PRD](https://github.com/metal-huang/smart-read/blob/main/docs/prd/20260914_PRD_%E7%BB%93%E6%9E%84%E6%84%9F%E7%9F%A5%E6%B8%90%E8%BF%9B%E5%BC%8F%E6%96%87%E6%A1%A3%E9%98%85%E8%AF%BB.md)** · **[AGENTS.md](https://github.com/metal-huang/smart-read/blob/main/AGENTS.md)**（源码仓文档，不随 npm 包分发）
- 本地门禁与基准命令见 [开发与验证命令](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md#design-docs)（`pnpm run check` / `pnpm run check:full`）。

## 许可证

[MIT](https://github.com/metal-huang/smart-read/blob/main/LICENSE)
