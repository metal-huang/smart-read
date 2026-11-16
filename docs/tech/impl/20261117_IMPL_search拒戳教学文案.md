# IMPL：search 拒收 doc_version 时补教学文案

> 日期：2026-11-17 · 小档直接实现（用户 2026-11-17 拍板，不另立 DESIGN）
> 范围：只改「`smart_read_search` + `unrecognized_keys` 且 keys 含 `doc_version`」这一种组合的报错文案。行为不变：仍 strict 拒收、仍走 `protocolError(InvalidParams=-32602)`。zod schema、CLI、其它工具与其它未知键的报错一字未动。

## 一、背景与拍板

给 `smart_read_search` 多传 `doc_version` 会被 zod strict 拒收（-32602），但原消息是纯校验输出（`Unrecognized key(s) in object: 'doc_version'`），没有教学——调用方不知道 search 无状态、根本不需要版本戳，可能反复带戳重试。

用户 2026-11-17 拍板：只在 search 拒收 `doc_version` 时补一句英文教学，说明 search 无状态、不需要版本戳、去掉 `doc_version` 重试；不改行为（照样拒收、照样 -32602），只改这一种情形的文案。

教学句（verbatim，运行时英文口径）：

```text
doc_version is not accepted by smart_read_search (it is stateless and needs no version stamp); remove doc_version and retry
```

## 二、改动点

落点唯一：`src/server.ts` 的 tools/call handler 里 zod 错误格式化处（`safeParse` 失败后拼 `detail` 的 `.map`）。当 `name === "smart_read_search"` 且 `issue.code === "unrecognized_keys"` 且 `issue.keys.includes("doc_version")` 时，把该 issue 的 message 替换为教学句；其余 issue 照旧用 `issue.message`。`<root>` 路径前缀、`Argument validation failed: ` 总前缀、`protocolError(ErrorCode.InvalidParams)` 全部不变。

边界语义：判定按契约的「keys **含** `doc_version`」，不是「恰等于」。`doc_version` 与其它未知键同传时，zod strict 把它们并进同一条 `unrecognized_keys` issue，该 issue 文案整体换成教学句；拒收行为不变，去掉 `doc_version` 重试后其它未知键仍按通用报错点名。

明确不动：三份 `argsSchema`（仍 `.strict()`）、CLI（已有自己的 `--doc-version` 教学）、工具与参数 description、Server instructions。

## 三、前后消息对照（实测）

测量时间 2026-11-17，工作区为 HEAD `6200039` + 本改动未提交状态；取证方式是真实 MCP 调用（`InMemoryTransport` + `createSmartReadServer` + SDK `Client`，search 传 `query="install"`、`doc_version="abc123abc123"`）。`MCP error -32602: ` 前缀由客户端 McpError 烙上，服务端消息以 `Argument validation failed:` 开头；两次实测 `code` 均为 -32602。

| 组合 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| search + `doc_version` | `Argument validation failed: <root>: Unrecognized key(s) in object: 'doc_version'` | `Argument validation failed: <root>: doc_version is not accepted by smart_read_search (it is stateless and needs no version stamp); remove doc_version and retry` |
| search + `foo` | `Argument validation failed: <root>: Unrecognized key(s) in object: 'foo'` | 与改动前逐字一致 |

## 四、测试与演出

新增 `tests/integration/search-doc-version-teaching.test.ts`（InMemoryTransport 端到端，独占 `tests/.tmp` 子目录）：

1. search + `doc_version` → -32602，消息含教学句全文、保留 `Argument validation failed:` 前缀、不再含 `Unrecognized key(s)`；
2. search + 其它未知键 `foo` → 仍通用 strict 报错点名 `foo`，不含教学句；
3. search + `doc_version` + `foo` → 仍 -32602，keys 含 `doc_version` 即触发教学句（边界语义钉死）；
4. search 正常查询 → 命中照常、响应照常回带 `doc_version`；
5. outline 续读缺 `doc_version` → 原 refine 教学消息不变，不含 search 教学句；
6. outline 未知键 → 通用报错，不含 search 教学句；
7. outline 带真实戳续读 → 照常成功；
8. section 缺 `doc_version` → 原 `required_error` 教学不变（含 `"unverified"` 指路），不含 search 教学句；
9. section 未知键 → 通用报错，不含 search 教学句；
10. section 正常调用 → 不受影响。

演出（2026-11-17 实测）：先以「不含教学句」的现状断言跑新套件，全绿（10/10），证明现状消息无教学；把两条教学断言翻转为「含教学句」后在改源码前跑，恰两条红（2 failed | 8 passed，通过的 8 条全是行为不变断言）；改 `src/server.ts` 后全绿。

既有相关套件同日实测全绿：`search-case-sensitive`（含既有「search 多传 doc_version 仍是 strict -32602」断言）、`handshake`、`ruling30-cas-stamp`、`section-unverified-stamp`、`search-actions`、`hint-replay`、`ruling32-envelope-contract`、`search-region-label`。现行测试数以 `npm test` 现查为准。

## 五、文档同步核查

逐字检索 PRD、`README.md`、`README.zh-CN.md`：对这条报错只有行为级描述（如「search 仍不接收 `doc_version`，多传仍是 strict -32602」/「search still rejects an extra `doc_version`」），没有引用报错原文；行为未变 ⇒ 无需同步。IMPL 裁定 32 篇引用的 `Unrecognized key(s): 'line'/'upto'` 是 section 旧键，与本组合无关，不动。

## 六、验证（2026-11-17 实测）

- `npm test -- tests/integration/search-doc-version-teaching.test.ts tests/integration/search-case-sensitive.test.ts tests/smoke/handshake.test.ts`：42/42 全绿。另跑 ruling30-cas-stamp、section-unverified-stamp、search-actions、hint-replay、ruling32-envelope-contract、search-region-label 六套件：60/60 全绿。
- `npm run check`（默认档）：11/11 全绿，含性能守卫·确定性检查项。
- `npm run check:full`：12/13 通过（构建、knip、全量测试、lint/重复代码对基线、文档引用守卫等全绿）；唯一失败是性能守卫稳态项 `section_chunk_hot`。如实记录与分辨如下：
  - 首跑 `section_heading_hot` 1.316ms（上限 0.65）与 `section_chunk_hot` 0.663ms（上限 0.22）双红；单独复跑 `check:perf`，heading 项回落通过（0.527ms），chunk 项仍红（0.851ms）；三跑 chunk 1.197ms。各轮 rme ±10~16%，离散度偏高。
  - **对照实验证明与本改动无关**：把 `src/server.ts` 工作树临时还原为 HEAD 版（`git restore --worktree --source=HEAD`，暂存区保留本改动），单跑 `check:perf`，`section_chunk_hot` 同样红（0.490ms，上限 0.22）；实验后 `git checkout -- src/server.ts` 从暂存区精确还原。即 HEAD 不带本改动也过不了该项。
  - 机理上也不可能相关：`bench/measure-hot.ts` 直接调 `src/router.ts` 的 `handleSection`，不经过本改动触碰的 `src/server.ts` tools/call 错误格式化分支。
  - 机器状态：本机常驻用户 Molio dev（vite/tsx watch）与多路 MCP 服务进程，测量期间 CPU 采样 9~27% 波动。`bench/verify-perf.ts` 头注（噪声偏移条边界说明）明言这种「持续负载抬高整轮 mean、rme 未必超质检闸」的形态两边都不吸收，「超限判红后由人看机器状态分辨」——本条即按该口径分辨为机器负载，非设计变更、非实现退化。
  - 处置：不改 bench 基线（超本任务范围；共享机器重钉基线须用户拍板，先例 2026-11-01 heading 项）。pre-commit 跑默认档，不含稳态项，提交不受阻。

## 七、文件清单

| 文件 | 改动 |
| :--- | :--- |
| `src/server.ts` | zod 错误格式化处：search + `unrecognized_keys` 含 `doc_version` 时替换该 issue 文案为教学句 |
| `tests/integration/search-doc-version-teaching.test.ts` | 新增：上述 10 条端到端断言 |
| 本文 | 新增落地记录 |

## 八、审查收口（2026-11-17）

独立对抗审查（跨模型：GLM，独立于实现侧 DeepSeek）**放行，无 P0/P1**。2 条 P2 均为本文已写明的可接受取舍，记档不改代码：

- **P2-1（记档不改）：混合键时其它未知键点名被教学句整体吞掉。** `doc_version` 与其它未知键（如 `foo`）同传时，zod strict 并进同一条 `unrecognized_keys` issue，该 issue 文案整体换成教学句，`foo` 在这一次报错里不被点名；去掉 `doc_version` 重试后仍按通用报错点名 `foo`。此即 §二 已写明的边界语义（keys「含」`doc_version` 即触发，不是「恰等于」），为拍板时接受的取舍。
- **P2-2（记档不改）：一条测试断言略冗余。** 不影响正确性与覆盖，保留现状。

审查独立复跑（2026-11-17，主仓 HEAD `6872146`，干净工作区；审查侧执行，非实现侧自报）：

- 定向测试：5 文件 76 条全绿。
- `npm run check:fast`：8/8 全绿。
- 真实 MCP 取证：教学句只在 `smart_read_search` + `doc_version` 组合出现；outline/section 的报错逐字未变。
- 性能守卫稳态项红与本改动无关：`bench/measure-hot.ts` 不 import `src/server.ts`（与 §六 的还原对照实验互证）。

以上测试数为本次审查快照（带日期与 HEAD）；易腐，后续以现场 `npm test` / `npm run check` 为准。