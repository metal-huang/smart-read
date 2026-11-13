# IMPL：section 允许 unverified 版本哨兵

> 日期：2026-11-13
> 方案：[DESIGN section 允许 unverified 版本哨兵](../../design/20261113_DESIGN_section允许unverified版本哨兵.md)
> 基线：主仓 `270e13c`，开工时工作区干净。
> 状态：**已实现，待独立对抗审查**。本篇不把方案标成完结。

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

notice 原文：

```text
doc_version was the explicit unverified sentinel, so this call did not compare versions and returned the file now on disk. Pass this response's doc_version back verbatim next time
```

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
- DESIGN 只补本篇指针，头部不标完结。

## 五、验收

- 新实现定向测试：墙钟 2026-11-14 00:08:19–00:08:21（+08:00）。`section-unverified-stamp.test.ts` 7 条与 `handshake.test.ts` 25 条通过。
- `npm run check`：墙钟 00:16:48–00:17:05（+08:00）。11/11 通过。lint warn 124，等于基线上限。
- `npm run check:perf`：00:09:57–00:10:10 一次全绿。之后 `check:full` 内的性能守卫与单独重跑出现 section 热路径越线。
- `npm run check:full`：00:17:05–00:17:59。12 项通过，性能守卫 1 项失败。失败的是 `section_full_hot` 0.131ms（上限 0.13）、`section_heading_hot` 0.659ms（上限 0.65）、`section_chunk_hot` 0.361ms（上限 0.22）。三项 rme 为 ±6.11%、±8.04%、±9.82%。

性能对照：临时把哨兵判断改成常量 `undefined`，其余代码不动，00:20:29–00:20:44 再跑 `npm run check:perf`。同样三项失败：0.136ms、1.607ms、0.442ms。当时处理器负载约 34%。随后已把判断改回。基线不改。这不是哨兵字符串比较引入的回归。

## 六、不做

- 不把字段改成可省。
- 不接受大小写变体、首尾空白、`latest` 或其他同义词。
- 不改戳算法、outline 续读、search strict 校验、heading、行号、depth、游标和查无规则。
- 不把哨兵写进 hint。
