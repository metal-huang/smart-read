# IMPL：section 允许 unverified 版本哨兵

> 日期：2026-11-13
> 方案：[DESIGN section 允许 unverified 版本哨兵](../../design/20261113_DESIGN_section允许unverified版本哨兵.md)
> 基线：主仓 `270e13c`，开工时工作区干净。
> 状态：**已实现并审查收口（2026-11-14）**。独立审查放行。收口见文末。

## 一、旧红

产品代码未改时，先写 `tests/integration/section-unverified-stamp.test.ts`。

```text
npx vitest run tests/integration/section-unverified-stamp.test.ts
```

墙钟 2026-11-13 23:58:43–23:58:45（+08:00）。vitest Start at 23:58:44，Duration 987ms。3 失败，2 通过，退出码 1。

关键失败：`doc_version="unverified"` 没有读到内容。`error` 是现有业务失败：

```text
doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document); this call was rejected.
```

文件改变后再传哨兵，同样走进这条失败，没有读到新内容。缺失教学消息当时还没有写明 `"unverified"`。outline 续读传哨兵失败、search 多传该字段仍是 -32602，这两条在旧实现上已经通过。

## 二、落地

- `src/router.ts`：只在 `handleSection` 的版本比对前识别完整字符串 `"unverified"`。哨兵跳过比对，仍读当前磁盘文件；响应回带 `makeDocVersion` 的真实 12 位戳。成功、文头零散行与查无三条出口都加同一条英文 notice。真实戳一致不加。哨兵路径上坐标对不上仍照读并报当前范围，但不再说「戳一致、文件版本没变」。hint 仍印真实戳。
- `src/server.ts`：只改 section 的 `doc_version` 参数 description 与缺失时的 zod 教学消息。工具级 description 放不下，没改。字段仍必填、非空。
- `src/types.ts`：只补哨兵注释。类型仍是必填字符串。
- 没有新工具、依赖、布尔参数或兼容开关。outline 续读与 search 的校验不动。

notice 原文（2026-11-14 修正：失败且未交付正文时不得说 returned the file now on disk）：

```text
doc_version was the explicit unverified sentinel, so this call did not compare versions and used the file now on disk. Pass this response's doc_version back verbatim next time
```

同一常量 `UNVERIFIED_DOC_VERSION` 放在 `src/types.ts`。`src/server.ts` 的参数 description 与缺失教学消息引用它，不再手写第二份字符串。`finalizeEnvelope` 的锚定 notice 与哨兵 notice 分两个槽位，版本比对之后的文头越界、节范围越界、查无、预算耗尽和成功路径都同时保留。文件不存在、白名单或打开失败发生在判断前，不加哨兵 notice。

## 三、描述长度

2026-11-14 00:08（+08:00），工作区含本次改动、尚未提交。读真实 `tools/list`：

| 文本 | UTF-16 码元 | UTF-8 字节 | 闸 |
| :--- | ---: | ---: | :--- |
| `smart_read_section` 工具 description | 1287 | 1296 | 1500 码元与 1900 字节；未改文案 |
| section `doc_version` 参数 description | 296 | 296 | 只守 1900 字节 |

其余工具与参数也都在闸内。最长的工具 description 是 search，1368 码元 / 1376 字节。

## 四、文档

- PRD 升到 v1.50，修订历史、§3.1.2、§3.1.5、§4.2、AC-2 同步。
- `README.md` 与 `README.zh-CN.md` 同步现行口径。
- `AGENTS.md` §4.3 同步。
- DESIGN 只补本篇指针。当时头部不标完结，收口见文末。

## 五、验收

- 新实现定向测试：墙钟 2026-11-14 00:08:19–00:08:21（+08:00）。`section-unverified-stamp.test.ts` 7 条与 `handshake.test.ts` 25 条通过。
- `npm run check`：墙钟 00:16:48–00:17:05（+08:00）。11/11 通过。lint warn 124，等于基线上限。
- `npm run check:perf`：00:09:57–00:10:10 一次全绿。之后 `check:full` 内的性能守卫与单独重跑出现 section 热路径越线。
- `npm run check:full`：00:17:05–00:17:59。12 项通过，性能守卫 1 项失败。失败的是 `section_full_hot` 0.131ms（上限 0.13）、`section_heading_hot` 0.659ms（上限 0.65）、`section_chunk_hot` 0.361ms（上限 0.22）。三项 rme 为 ±6.11%、±8.04%、±9.82%。

性能对照：临时把哨兵判断改成常量 `undefined`，其余代码不动，00:20:29–00:20:44 再跑 `npm run check:perf`。同样三项失败：0.136ms、1.607ms、0.442ms。当时处理器负载约 34%。随后已把判断改回。基线不改。这不是哨兵字符串比较引入的回归。

## 六、失败出口补齐（2026-11-14）

机械预审 5 条中，第 4 条驳回：`locateSection` 原注释仍在原位，未做整理。其余 4 条按上面的常量、双槽 notice 与文案修正处理。

定向复测：墙钟 2026-11-14 00:50:51–00:50:54（+08:00）。`section-unverified-stamp.test.ts` 10 条与 `handshake.test.ts` 25 条通过。新增锁定文头越界、节范围越界、查无、预算耗尽都带哨兵 notice；相对路径退回 cwd 的查无响应同时有两类 notice；失败文案不再包含 `returned the file now on disk`。

门禁：`npm run check` 于 00:51:51–00:52:37 通过，11/11。`npm run check:perf` 于 00:52:37–00:52:50 失败：`section_heading_hot` 0.933ms（上限 0.65）、`section_chunk_hot` 0.489ms（上限 0.22）。`npm run check:full` 于 00:52:50–00:53:31 只有性能守卫失败，同两项为 1.022ms 与 0.772ms。

同机对照：临时把哨兵判断改成常量 `undefined`，00:53:52–00:54:05 再跑 `npm run check:perf`。处理器负载当时约 9%。`section_chunk_hot` 仍失败，0.234ms，上限 0.22ms。判断随后改回，基线未改。改回后再跑，00:54:28–00:54:41 通过：heading 0.363ms，chunk 0.216ms。越线是同机计时噪声，不是哨兵判断引入的回归。

## 七、版本不符仍保留路径说明（2026-11-14）

section 的戳不符分支改为 `finalizeEnvelope(businessFailure(...), opened.notice)`。第三参数省略，不符戳不加哨兵 notice。outline 续读的同类出口仍直接返回：发现但本次不扩。当时 DESIGN 头部不标完结，收口见文末。

定向测试：墙钟 2026-11-14 01:13:59–01:14:02（+08:00）。`section-unverified-stamp.test.ts` 11 条通过，含相对路径旧戳同时保留 cwd notice、不带哨兵 notice。`npm run check` 于 01:14:06–01:14:23 通过，11/11。`npm run check:perf` 于 01:14:23–01:14:36 通过。未跑 `check:full`，性能阈值未改。

## 八、不做

- 不把字段改成可省。
- 不接受大小写变体、首尾空白、`latest` 或其他同义词。
- 不改戳算法、outline 续读、search strict 校验、heading、行号、depth、游标和查无规则。
- 不把哨兵写进 hint。

## 九、审查收口（2026-11-14）

三次审查均放行。性能阈值未改。

- 主路径：`6a5696c` 后独立审查放行。`doc_version` 仍必填；section 只接受完整字符串 `"unverified"`，读当前磁盘文件，响应回真实戳。
- 失败出口：机械预审发现缺口，原实现方同意并在 `59055d2` 修复。版本比对之后的 section 出口同时保留 cwd notice 与哨兵 notice；失败文案不再声称 returned the file；哨兵常量只有一处。该补丁经独立审查放行。
- 旧戳路径说明：`82ef1de` 在旧戳版本不符时也保留 cwd notice，不加哨兵 notice。独立审查放行。
- outline 续读的同类出口本次未扩。
