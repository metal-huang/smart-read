# DESIGN：section 允许 unverified 版本哨兵

> 交付状态：**已完结（2026-11-14 定稿）**。查证：`git log 270e13c..82ef1de`；定向测试 `tests/integration/section-unverified-stamp.test.ts` 与 `npm run check:fast`。
> 日期：2026-11-13 · 状态：**已实现并审查收口（2026-11-14）**。实现、失败出口与旧戳路径说明均已落地，独立审查放行。
> 范围：`smart_read_section.doc_version` 的值空间。字段仍必填，不新增工具或参数。
>
> 落地记录见 [IMPL section 允许 unverified 版本哨兵](../tech/impl/20261113_IMPL_section允许unverified版本哨兵.md)。

## 一、问题

外部工具可以给出源文件行号，但不给 SmartRead 的 `doc_version`。现在 section 把该字段当必填的版本戳，漏传走 -32602，调用方只能先跑一次 outline 或 search 取戳。

这一次多余调用也不能证明内容仍是外部工具当时看到的内容。行号产生于 T0，取戳发生于 T2；中间文件若改过，新戳只能证明现在读的是新文件。

2026-11-13 用户拍板采用显式哨兵：字段仍必填，只有传 `"unverified"` 才允许跳过比对。漏传仍拒绝。

## 二、契约

1. `doc_version` 继续必填、非空。缺失、空串、null 仍走现有 -32602。
2. 唯一哨兵是完整字符串 `"unverified"`。不接受大小写变体、首尾空白、`latest` 或其他同义词。
3. 哨兵只对 `smart_read_section` 生效。outline 续读仍要求上一窗的真实戳；search 仍不接收 `doc_version`，多传仍是 strict -32602。
4. section 收到哨兵时：
   - 读磁盘上的当前文件；
   - 跳过版本比对，不把哨兵当成与真实戳不符的业务失败；
   - 响应回带当前文件的真实 12 位戳，不回带 `"unverified"`；
   - `notices` 增加一条英文：本次由调用方声明未比对，使用的是当前磁盘文件；下次请原样回传响应里的真实戳。这条 notice 不声称正文已经交付，正文是否交付由 `error` 或 `payload` 表达。
   - 版本比对之后形成的 section 响应都带这条 notice，包括成功、文头越界、节范围越界、查无和预算耗尽。它与相对路径退回服务端 cwd 的锚定 notice 同时保留，不能互相覆盖。文件不存在、白名单或打开失败发生在版本判断前，不加这条 notice。
5. 真实戳与当前文件一致时，行为不变，不多发这条 notice。真实戳不符时，仍是现有业务失败，不读内容。
6. 哨兵不改变 heading、行号、depth、游标和查无规则。它只跳过版本比对。
7. 参数 description 用英文写明三种值：上一次响应的真实戳、显式哨兵，以及缺失仍拒绝。缺失时的 zod 教学消息也写明可传 `"unverified"`。
8. 现有描述长度闸不得破：工具级 1500 码元与 1900 字节，参数级 1900 字节。若工具级描述放不下哨兵说明，只放在参数 description，不删现有关键契约。

## 三、不做

- 不把字段改成可省。漏传不能静默变成不比对。
- 不新增 `unverified: true` 布尔参数，避免“既传戳又声明不比对”。
- 不新增只返回版本戳的工具。后取的新戳不能证明外部行号仍对应旧内容。
- 不改 outline 续读、search strict 校验、戳算法或响应字段。
- 不把哨兵写进可照抄的 hint。hint 仍印真实戳。

## 四、验收

1. 旧实现下，传 `"unverified"` 会进入版本不符的业务失败。先跑测试证明这一点，再改产品。
2. 新实现下，哨兵能读到当前内容；响应的 `doc_version` 是 12 位真实戳；notice 声明未比对。
3. 把该真实戳原样回传后成功，且不再带 unverified notice。文件改变后用旧戳仍失败。
4. 缺失、空串、`"Unverified"`、`" unverifed"`、`"latest"` 都不走哨兵路径。前两者是用法错误；后三者是普通不匹配。
5. outline 续读传哨兵仍失败；search 多传该字段仍是 -32602。
6. 描述长度双闸全绿。跑定向测试、`npm run check`、`npm run check:perf` 与 `npm run check:full`，再做独立对抗审查。

## 五、落点

- `src/server.ts`：参数 description 与缺失教学消息。
- `src/router.ts`：只在 section 的版本比对前识别哨兵。
- 集成测试：哨兵、真实戳回传、文件变更、非法变体、outline 与 search 边界。
- PRD 与修订历史、README 双档、AGENTS 现行口径同步；新建 IMPL。无新依赖。
