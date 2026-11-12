# IMPL：heading 入参码位上限

> 日期：2026-11-11
> 方案：[DESIGN heading 入参码位上限](../../design/20261111_DESIGN_heading入参码位上限.md)
> 状态：实现与自动化测试已落地；独立对抗审查尚未进行，本方案不标完结。

## 一、落地契约

- `CONFIG.headingMaxChars = 2500`，单位是 Unicode 码位。`smart_read_section.heading` 仍可省；提供时非空，恰好 2500 接受，2501 起拒绝。
- tools/list 的 JSON Schema `maxLength` 与 zod 校验同取该常量。zod 使用 `for...of` 逐码位计数，超过上限立即返回 false；没有用会数 UTF-16 码元的 `.max()`。
- 超限沿既有 zod strict → -32602 路径，英文消息包含 `heading`、`2500`、`Unicode codepoints`，并指向 outline 截断显示形态或 `section_line`。
- 没有改 router、四级标题匹配、响应包装或业务查无分支；没有新增依赖、工具、配置开关或业务错误类型。

## 二、旧实现红证（2026-11-11）

基线为 `8bee962`，产品代码尚未改动，只加入 `tests/integration/heading-limit.test.ts` 的协议边界测试。运行：

```text
npm test -- tests/integration/heading-limit.test.ts --reporter=verbose
```

结果为 1 个测试文件失败：2500 普通码位与 astral 两条边界通过，2501 用例失败；Vitest 报告 `expected { content: [ { type: 'text', …(1) } ] } to be an instance of Error`。这证明旧实现没有把 2501 码位作为 -32602 协议错误拒绝。

随后用一次性 `npx tsx -e` InMemoryTransport 探针调用同一旧实现，2501 个普通码位得到的实际业务包装为：

```json
{
  "structure_level": "full",
  "error": "No section … matches heading …",
  "has_content": false
}
```

探针里的完整错误以 `No section in … matches heading` 开头，并给出现有 `section_line` 候选。也就是说旧行为确实落入业务查无，不是参数校验通过后的成功读取，更不是协议拒绝。

## 三、实现要点

1. `src/config.ts` 在定位相关常量区登记 2500，并记录 2182 码位最大目录构成与余量用途。
2. `src/server.ts` 的 section `heading` 属性增加同源 `maxLength`；参数 description 写明上限以及长源标题的两种合法替代凭据。
3. zod 在既有 `.min(1)` 后增加码位 `refine`。计数到 2501 即停，避免展开整份超宽输入；错误仍由统一的 `Argument validation failed` 协议路径装配。
4. `tests/integration/heading-limit.test.ts` 通过真实 MCP client/server 往返覆盖普通与 astral 边界、空串、仅 `section_line`、tools/list 同源、最大目录构成及真实 outline 整行回放。
5. `tests/smoke/handshake.test.ts` 把新增参数 description 契约纳入既有英文与双闸冒烟套件。

最大构成测试不是只手拼字符串：它调用真实 `outlineLine` 渲染器，以 2000 码位标题截断、四位七位数尾注和五个各 20 码位 tags 构造，逐段钉住 37 / 34 / 111，并断言整行恰为 2182、低于 2500 且能通过协议校验。真实回放文档的源标题为 2606 码位；测试将实际 outline 印出的「截断标题 + 后缀 + 尾注 + 五个 tags」整行原样作为 `heading`，不再另给 `section_line`，断言定位到解析出的同一行号范围。

## 四、新绿与项目检查（2026-11-11）

实现后运行：

```text
npm test -- tests/integration/heading-limit.test.ts --reporter=verbose
```

结果为该文件全部通过，覆盖六组协议与回放场景。另一定向回归命令为：

```text
npm test -- tests/integration/heading-limit.test.ts tests/integration/ruling24-locator.test.ts tests/smoke/handshake.test.ts --reporter=verbose
```

其中新增真实回放首次红在测试误假设同频 tags 的排列顺序；实际五个 tags 完整但按既有确定性排序输出。只修正测试为比较排序后的 tags 集合，产品代码未因此改变。最终合并定向复跑为 3 个文件、58 条测试全部通过。

项目级检查结果：

- `npm run check`：最终 11/11 项通过。首轮唯一红项是新增测试循环内 await 造成 lint 警告超过基线；改为并发请求后统一断言，并拆分 describe 避免新增函数长度警告，复跑全绿，未改基线。
- `npm run check:perf`：通过 22 项确定性断言、5 项冷启动带宽与 6 项稳态带宽。
- `npm run check:full`：最终 13/13 项通过，含构建、knip、类型检查、全量测试、文档引用守卫与完整性能守卫；lint 为 error 0、warn 124（上限 124），重复代码各维度为 0。

## 五、同步文件

- 产品：`src/config.ts`、`src/server.ts`。
- 测试：`tests/integration/heading-limit.test.ts`、`tests/smoke/handshake.test.ts`。
- 契约与说明：`AGENTS.md`、PRD 主文及修订历史、`README.md`、`README.zh-CN.md`。
- 文档闭环：本篇 IMPL；DESIGN 已回指本篇，未加完结状态。

## 六、独立审查收口（2026-11-12）

独立对抗审查放行，无 P0、P1、P2。

审查在临时 worktree 运行 `tests/integration/heading-limit.test.ts` 与 `tests/smoke/handshake.test.ts`，2 个文件、31 条测试通过；`npm run check:fast` 8/8 通过。审查另在旧基线 `8bee962` 用真实 MCP 复现 2501 码位进入业务查无，确认 §二 的旧红成立。

§二 旧探针摘录多写了 `has_content`。旧响应没有这个字段。该多余字段不影响旧红结论。
