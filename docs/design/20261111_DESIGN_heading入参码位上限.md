# DESIGN：heading 入参码位上限

> 交付状态：**已完结（2026-11-12 定稿）**。查证：`git log 8bee962..8026469`；独立审查在临时 worktree 运行 `tests/integration/heading-limit.test.ts`、`tests/smoke/handshake.test.ts` 与 `npm run check:fast`。
> 日期：2026-11-11 · 状态：**方向已拍板，设计待用户确认**
> 范围：`smart_read_section.heading` 的输入长度校验；不改变定位匹配、响应包装或其他工具。

## 一、背景与边界

`heading` 当前只有非空约束，没有长度上限。成功响应不回显入参，失败响应的 `requested` 与候选标题已有限长，因此这不是响应膨胀漏洞；剩余问题是调用方自发提交超长字符串后，服务端进行多级标题匹配的线性成本。

2026-11-11 用户拍板增加码位上限。上限必须兼容现行「照抄目录那一行」契约，不能只按源标题长度设闸，否则目录中经过截断、附尾注与 tags 的合法定位凭据可能被自己的入参校验拒绝。

不做：

- 不改变四级标题匹配、行号消歧或 `doc_version` 规则。
- 不限制 `section_line`、`path` 或 search 的既有入参；search query 已有独立码位闸。
- 不新增工具、依赖或业务错误类型。
- 不为超长原始标题保留绕过路径；需要时可使用目录截断形态或 `section_line`。

## 二、阈值推导

新增 `CONFIG.headingMaxChars = 2500`，单位为 **Unicode 码位**，不是 UTF-16 码元，也不是 UTF-8 字节。

目录一行的最大形态为：

```text
<truncated-title> <{start-end children size}> [tags]
```

按 2026-11-11 现行常量与单文件上限推导：

| 组成 | 码位上限 |
|---|---:|
| 目录标题 | 2000 |
| `...(over 2000 code points; truncated)` | 37 |
| 四位最多七位十进制数的 ` {start-end children size}` 尾注 | 34 |
| 五个各 20 码位 tags 的 ` [a, b, ...]` | 111 |
| 合计 | 2182 |

2500 比当前最大目录整行多 318 码位，用途是容纳数字位数、标记文字或 tags 格式的小幅演进，不是允许把目录正文塞进入参。若相关格式常量将来变化，必须重新核对上限；测试要直接构造最大形态，防止静默失配。

`heading` 是导航凭据而不是全文检索输入。超过 2500 码位的源标题仍能通过 outline 的截断显示形态或 `section_line` 定位，不需要保留超长的原始标题入口。

## 三、协议与校验契约

1. `heading` 继续可省；提供时仍须非空，且最多 2500 Unicode 码位。
2. 恰好 2500 码位接受，2501 码位拒绝。for-of 计数到上限后提前退出，避免先展开整份超宽输入。
3. 超限是用法错误，走现有 zod strict → **-32602**；英文错误消息明确写出上限与正确做法：使用目录中显示的定位形态，或改用 `section_line`。
4. 不进入文档读取与业务失败包装，不新增 in-band `error` 分支。
5. JSON Schema 的 `maxLength` 取同一 `CONFIG.headingMaxChars`；zod 用码位计数 refine，不使用按 UTF-16 码元计数的 `.max()`。
6. heading 参数 description 用英文写明上限及与目录截断形态的关系，继续受工具/参数描述既有长度闸约束。

## 四、不变式与验收

### 协议边界

- 2500 个普通码位与 2500 个 astral 字符均通过参数校验；后者包含 5000 个 UTF-16 码元，证明闸没有数错单位。
- 2501 个码位返回 -32602，错误含 `heading`、`2500`、`Unicode codepoints`，并提示可使用 `section_line`。
- 空字符串仍按现有用法错误拒绝；未给 heading 但给 section_line 的调用不受影响。
- tools/list 的 `maxLength` 与 CONFIG 同源，description 长度双闸不破。

### 合法目录凭据回归

- 用最大标题、最大数字尾注和五个最大 tags 构造目录行，证明 2182 码位的现行最大形态低于 2500。
- 对真实超长标题文档，将 outline 实际印出的整行原样作为 `heading` 回传，定位成功；截断后缀与尾注/tags 剥除仍走既有四级匹配。
- 超长原始标题不经过闸的既有行为需要变化：2501 码位在定位前即拒，不能把业务查无响应当作参数校验通过。

### 演出与项目检查

先在旧实现上运行超限协议测试，确认它没有被 -32602 拒绝，再实现至全绿。运行定向测试、`npm run check`；触及性能守卫覆盖的 src 时另跑 `npm run check:perf`，交付前跑 `npm run check:full`。实现后进行全新会话的独立对抗审查，再由实现侧复核发现。

## 五、实现与文档落点

- `src/config.ts`：常量与阈值依据。
- `src/server.ts`：JSON Schema、码位 refine、英文教学消息与参数 description。
- 相关 smoke/integration/unit 测试：边界、astral、最大目录行与真实回放。
- PRD 与修订历史、README 双档补入参上限；新建 IMPL 记录实现与实测，并回写本篇实现指针。

实现落地、旧红/新绿证据与验证命令见 [IMPL heading 入参码位上限](../tech/impl/20261111_IMPL_heading入参码位上限.md)。

无新增依赖；v1 发布前直接采用新契约，不留旧模式开关。
