# IMPL：响应 payload 字节字段改名

> 日期：2026-11-12
> 方案：[DESIGN 响应 payload 字节字段改名](../../design/20261111_DESIGN_响应payload字节字段改名.md)
> 基线：主仓 `d38f457`。实现开始时产品代码已有未提交的顶层改名，本篇在该现场上补测试、文档与旧红证据，不回退那些改动。
> 状态：实现与自动化测试已落地；独立对抗审查尚未进行，本方案不标完结。

## 一、落地契约

- 公共响应包装顶层字段由 `size_bytes` 改为 `payload_bytes`，不留别名、双发或开关。
- 算法不变：`Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")`。只量 payload JSON，不含 `structure_level`、`doc_version`、hint、notice，也不是整份响应，更不是磁盘文件大小。
- 不改 `file_meta.size_bytes`、`children[].size_bytes`、大纲条目 `size_bytes`、目录尾注、section 的 `content_bytes` / `direct_bytes` / `subtree_bytes` / `remaining_bytes`。
- 遥测字段名不改。`response_bytes` 改读 `envelope.payload_bytes`；遥测 `size_bytes` 仍是文件 stat。候选响应回校仍只对最终响应记一次。
- 40 KB 闸仍量整份响应 JSON，本单元不改闸值。

## 二、旧实现红证（2026-11-12）

产品代码在本轮开始前已被改过，不能把现行实现当成「还没改、先跑红」。演出步骤是：

1. 把当时的 `src/envelope.ts` 与 `src/types.ts` 复制到仓库外临时目录 `%TEMP%\payload-bytes-rename-d38f457`。
2. 只对这两个文件执行 `git checkout -- src/envelope.ts src/types.ts`，恢复到 `d38f457`。没有 checkout 测试文件，也没有 stash。
3. 运行：

```text
npm test -- tests/integration/payload-bytes.test.ts --reporter=verbose
```

4. 无论测试成败，把临时副本覆盖回这两个文件。覆盖后 SHA256 与检出前一致。

恢复后的 HEAD 构造仍是顶层 `size_bytes: Buffer.byteLength(text, "utf8")`，遥测 `response_bytes: envelope.size_bytes`。

结果：1 个文件失败，4 条里 3 条失败、1 条通过。开始时间 20:27:11（Asia/Shanghai），耗时 679ms。

- 三个工具的成功响应：`expected { structure_level: 'full', …(5) } to not have property "size_bytes"`，实际顶层 `size_bytes` 为 726。
- 业务失败：同样仍有顶层 `size_bytes`，缺文件那条的值是 4（`JSON.stringify(null)` 的 UTF-8 字节数）。
- 遥测：`expected 726 to be undefined`。旧实现没有 `payload_bytes`，`response_bytes` 仍读旧顶层字段。
- 「children 与目录尾注保持 size_bytes」通过。这条锁的是不许改名的字段，旧实现本来就满足，所以它不是改名红灯。

## 三、新绿（2026-11-12）

同一命令加上相关回归：

```text
npm test -- tests/integration/payload-bytes.test.ts tests/integration/search-actions.test.ts tests/integration/answer-eval.test.ts tests/integration/m2-actions.test.ts tests/smoke/handshake.test.ts tests/unit/metrics.test.ts --reporter=verbose
```

开始时间 20:28:12（Asia/Shanghai）。6 个文件、120 条测试全部通过，耗时 2.55s。

## 四、同步范围

- 产品：`src/envelope.ts`、`src/types.ts`。只改顶层字段名与遥测读取点。
- 测试：新增 `tests/integration/payload-bytes.test.ts`；`answer-eval`、`m2-actions`、`search-actions`、`handshake`、`metrics` 里把响应包装顶层断言改为 `payload_bytes`。文件、章节和遥测样本里的 `size_bytes` 保持原名。
- 现行契约：PRD v1.49 与修订历史、`README.md`、`README.zh-CN.md`。
- 会把旧顶层字段名当成现行实现的 DESIGN/IMPL：裁定 32 的「明确不做」、工具描述触发力的计量口径、E1 破坏性变更表、裁定 33 的字节口径、section 子节封顶的实测句、D 组「按整个响应体算」的旧句。历史叙述保留旧名，并写明 2026-11-12 已改名。
- 本篇；DESIGN 已回指本篇，未加完结状态。

## 五、项目检查（2026-11-12，本机）

- `npm run check`：首轮 10/11，唯一红项是新测试 `toMatchObject(expect.any(Number))` 触发 4 条 `@typescript-eslint/no-unsafe-assignment`。改为按字段断言 `typeof === "number"` 后复跑，11/11 通过。lint 为 error 0、warn 124（上限 124）。未改基线。
- `npm run check:perf`：通过。22 项确定性断言、5 项冷启动带宽、6 项稳态带宽。未改阈值。
- `npm run check:full`：13/13 通过，含构建、knip、类型检查、全量测试、文档引用守卫与完整性能守卫。

另有审查 worktree `<worktree>/smart-read-heading-review`（detached `8026469`）。检查期间未见它正在跑 heading 测试，没有结束任何外部进程。
