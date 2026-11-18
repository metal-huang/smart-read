# DESIGN：配套 CLI（与 MCP 能力对齐）

**交付状态：已完结（2026-11-14 定稿；2026-11-16 改判移除 `-o`，改为纯只读输出）**。本方案覆盖的配套 CLI——outline / section / search 三个动作、三档退出码、只剥 JSON 外皮的输出契约——已全部落地交付，并走完两轮独立审查与收口。**2026-11-16 用户拍板移除 `-o`**：CLI 只写 stdout，写文件由调用方 shell 重定向，CLI 不持有任何写路径（理由与实测见 §六-2）。查证：`git log --oneline 3e9f129..HEAD`（设计 → 输出契约细化 → 实现 → 两轮修复 → 移除 `-o`）；CLI 测试套件 `npx vitest run tests/unit/cliArgs.test.ts tests/unit/cliInternals.test.ts tests/integration/cli-actions.test.ts tests/integration/cli-bytes.test.ts`；`npm run check:fast`。落地与审查记录见 IMPL「七、独立审查返修」「九、审查收口」与「十、移除 `-o`」。本文下方成文时刻的自述以本状态行为准。

> 日期：2026-11-14 · 状态：**已实现并审查收口（2026-11-14）**
> 范围：新增子命令式 CLI。只覆盖 MCP 现有三个动作（outline / section / search）与输出到文件。不改 MCP 服务端行为、工具集与 wire 契约。
> 实现记录：[IMPL 配套 CLI 与 MCP 能力对齐](../tech/impl/20261114_IMPL_配套CLI与MCP能力对齐.md)（文件清单、退出码映射、踩坑、省 token 实测）

## 一、拍板

2026-11-14 用户拍板两件事：

1. CLI 要做。推翻 2026-10-16「继续挂待排期、不立项」的决定。
2. 范围与 MCP 现有能力对齐。不做多文件批量、`--level` 层级过滤这类 MCP 本身没有的能力。

因此本设计只把已稳定的三件能力搬到命令行，不新增产品语义。

## 二、为什么做

MCP 与 CLI 是互补关系，不是替代：

| 场景 | 用哪个 | 原因 |
| --- | --- | --- |
| Agent 自主阅读 | MCP | 需要结构化响应、版本戳并发校验、错误响应包装 |
| 人快速查看 | CLI | 不进 Agent 上下文，直接打印到终端 |
| 脚本批处理 | CLI | 可管道、可重定向 |
| 调试验证 | CLI | 不起 MCP 会话就能看解析结果 |

CLI 的结构性优势在**输出不进模型上下文**：正文直接落终端或由调用方重定向到文件，成本从「与文档大小成正比」变成「与查询次数成正比」。MCP 做不到，因为返回字节必然进上下文。（2026-11-16：原表述把这条优势挂在 `-o` 上；`-o` 移除后优势仍在，只是写文件这一步交给 shell 重定向。）

## 三、命令形态

二进制名 `smart-read`，与现有 `smart-read-mcp`（stdio 服务入口）并存，互不影响。

```bash
# 默认输出文档地图，不输出正文
smart-read file.md

# 读取指定章节（标题，或 --line 行号）
smart-read file.md "Section Name"
smart-read file.md --line 120

# 搜索
smart-read file.md --search "query"

# 存文件：由 shell 重定向（CLI 只写 stdout，2026-11-16 起无 -o）
smart-read file.md "Section Name" > out.md
```

对应关系：

| CLI | MCP 工具 |
| --- | --- |
| 无参数（默认） | `smart_read_outline` |
| 位置参数标题或 `--line` | `smart_read_section` |
| `--search` | `smart_read_search` |

参数命名与 MCP 入参保持一致，能复用的直接复用：`--depth`、`--content-offset`、`--start-from-line`、`--context`（search）、`--limit`（search）。

## 四、输出契约（2026-11-14 用户追加拍板：只剥 JSON 的皮）

**CLI 不输出 JSON，但内容形态与 MCP 保持一致。** 2026-11-14 用户指出：CLI 因为是一次性命令，不需要 JSON 层层包裹，也不需要信封、版本戳、字节统计这些复杂字段；纯文本输出反而更省 token，且便于调用方用组合、截断、过滤进一步压缩。**同时明确：只剥外层，不重新设计格式。** 目录行、正文、命中文本的形态一律沿用 MCP 现有产物，不改写、不重排、不增删成分。

据此锁定：

1. **无 JSON、无信封、无字段名**。不输出 `structure_level`、`doc_version`、`payload_bytes`、`hints`、`notices`、`structure_quality`、`file_meta`、`breadcrumb`、`children` 这些字段名与它们的值。MCP 需要它们是因为要在一份响应里同时表达成败、并发校验与降级；CLI 用退出码与 stderr 表达同一件事。
2. **outline**：原样打印 `payload.structure.outline` 这段文本。目录行保持原形态，`{起-止 子节数 规模}` 尾注与 `[tags]` 全部保留，不裁剪、不加标题行、不加说明句、不加分隔线。
3. **section**：原样打印 `payload.content` 这段文本。不加 `content` 字段名、不加引号、不做 JSON 转义、不重排正文。正文被截断时，把续读所需的 `content_offset` 写到 stderr，退出码仍为 `0`。
4. **search**：原样打印 `payload.results` 这段文本，包括其中已有的命中行与锚点行形态。不重排、不改写成别的格式、不做 JSON 包裹。
5. **错误**：stderr 单行人话，语义由退出码承载。不打印 JSON 错误对象。
6. **可管道组合**：无装饰横幅、无颜色、无行尾多余空格，输出可直接喂给 `head`、`grep`、`sed`、`wc`。调用方靠这些工具做截断与过滤，是 CLI 省 token 的主要来源。
7. **本轮不做 `--json` 模式**。需要结构化数据的场景仍走 MCP。
8. **不新增只属于 CLI 的裁剪开关**。不加 `--lines-only`、不加去掉 tags 的选项。要更短的输出，调用方用 `sed`、`cut`、`grep` 自行处理。

### 退出码（2026-11-16 改为无 `-o`，只读输出）

1. **stdout 只放内容**；诊断一律走 stderr。
2. **CLI 只写 stdout，不写任何文件**（2026-11-16 用户拍板，取代原 `-o <path>`）。要存文件由调用方的 shell 重定向完成：`smart-read docs/a.md "Setup" > out.md`。原 `-o` 及配套的「拒绝覆盖源文件」守卫已整体删除；现在传 `-o` 是未知旗标 ⇒ 退出码 2。
3. **退出码三档**：
   - `0`：成功。含「文件没有标题结构」这类正常降级。
   - `1`：业务查无。章节找不到、搜索无命中、行号越界。
   - `2`：用法错误或环境错误。参数不合法、文件不存在、不可读。（不再有「`-o` 写入失败」这一类——CLI 不写文件。）
4. **不做交互**：不提示、不等待输入、不写临时文件。

## 五、实现落点

1. 复用现有解析与渲染管线，不重写：`parseStructure`、`indexSections`、`outlineRender`、`readSection`、`buildSearchIndex`、`hitFormat`。
2. CLI 与 MCP 走同一套业务函数，只在外层包参数解析与输出格式。**不复制一份业务逻辑**，避免两边行为漂移。
3. `src/cli/` 新目录放参数解析、输出渲染与退出码映射。`src/` 现有模块不为 CLI 改接口；若某个函数目前只服务 MCP 而需要薄封装，加在 `src/cli/` 内。
4. `package.json` 增加 `bin.smart-read`，指向构建产物里的 CLI 入口。构建脚本同步产出该入口。
5. 无新运行时依赖：参数解析手写，不引入 commander / yargs 这类库。

## 六、红线口径

1. **零网络**不变。CLI 不发任何请求。
2. **零外部持久化**（2026-11-16 改为无 `-o`，只读输出）：MCP server 与 CLI 均不写盘。CLI 只往 stdout 输出，写文件由调用方 shell 重定向——**写文件由调用方重定向**这一条是本次改判的核心：CLI 由模型经 shell 调用，模型想写文件本来就能用 `>`，CLI 自己再开一个写文件入口只增加攻击面（原 `-o` 曾可经硬链接静默覆盖源文档，实测证据见 [IMPL §10.1](../tech/impl/20261114_IMPL_配套CLI与MCP能力对齐.md)），换不来真正安全。因此 CLI 不持有任何写路径。
3. **遥测例外不变**（2026-11-14 审查返修保留）。遥测开启时，CLI 沿用 §2.2 既有的本地遥测例外：它裸构造 `Runtime`，`telemetry.enabled: true` 时与 MCP 一样装落盘 sink，跑一次就把一条元数据写进 `~/.smartread/metrics/YYYYMMDD.jsonl`。实测证据见 [IMPL §7.8](../tech/impl/20261114_IMPL_配套CLI与MCP能力对齐.md)。这是**既有例外的沿用**，不是新开例外——同一份目录、同样默认关、同样只记元数据、同样写失败静默。原文曾写「CLI 本身同样无状态、零网络，`-o` 之外不落任何盘」，那句话与实测相反，已改。
4. CLI 不读写会话状态，与 MCP 一样无状态。不加历史、不记最近打开的文件。

## 七、不做

- 不做多文件批量与 `==> path <==` 头。
- 不做 `--level` 层级过滤。
- 不做交互式浏览、分页器或彩色输出。
- 不改 MCP 工具集、参数、wire 字段或响应文案。
- 不把 CLI 变成第二套业务实现。
- 不做 shell 补全、配置子命令、`--version` 之外的元命令。
- 不引入参数解析或终端渲染依赖。
- **不输出 JSON，不做 `--json` 模式**（2026-11-14 用户拍板）。需要结构化字段的场景走 MCP。
- **不重新设计输出格式**（2026-11-14 用户拍板）：只剥 JSON 外层，目录行、正文与命中文本一律沿用 MCP 现有产物，不裁剪 tags、不改 search 行形态、不加重排。
- 不加只属于 CLI 的裁剪开关（如 `--lines-only`、去 tags）。要更短就由调用方用 `sed`、`cut`、`grep` 处理。
- 不在 stdout 打印版本戳、字节数、结构档位、hint 或 notice。这些在 MCP 里有契约作用，在终端是纯开销。
- **不写任何文件，不做 `-o`**（2026-11-16 用户拍板）。写文件由调用方 shell 重定向；传 `-o` 按未知旗标退出 2。

## 八、验收

1. 三个动作各有集成测试：地图、读章节（标题与行号两种定位）、搜索。
2. 默认输出是地图，不含正文。
3. **CLI 只读**（2026-11-16 取代原 `-o` 验收）：`-o` 已移除，传它按未知旗标退出 2（三个动作一致）；跑完三个动作后工作目录无新增文件；`shell 重定向`得到的文件内容与 stdout 逐字节相同。
4. 退出码三档各有测试：成功、业务查无、用法或环境错误。
5. 无标题文档、空文件、非 UTF-8 文件、不存在文件四种降级路径都不抛异常。
6. CLI 与 MCP 对同一文件同一章节输出的正文完全一致（同一管线，用对照断言钉死）。
7. **输出里不含 MCP 元数据字段名**：对三个动作的 stdout 各断言一次，禁止出现 `structure_level`、`doc_version`、`payload_bytes`、`next_actions_hint`、`notices`、`structure_quality`、`file_meta`、`breadcrumb`、`children` 这些痕迹。
8. **内容形态与 MCP 逐字一致**：outline 的 stdout 必须等于 `payload.structure.outline`；section 的 stdout 必须等于 `payload.content`；search 的 stdout 必须等于 `payload.results`。三条都用全等断言，不做近似比较。这同时保证「只剥皮、不重设计」。**结尾换行按终端惯例补一个**：payload 文本自己不带尾换行时 stdout = 文本 + 一个 `\n`；payload 自带尾换行时不再叠加。断言写全等，不得用"去掉换行再比"绕过。
9. **省 token 有实测**：同一文件同一动作，CLI 的 stdout 字节数小于对应 MCP 响应的 `payload_bytes`。写进 IMPL 时要写清对照的是哪个数（`payload_bytes` 还是整个响应），并带测量时间。
10. `npm run check`、`npm run check:perf`、`npm run check:full` 全绿；新增代码进 lint 与类型检查面。
11. 独立对抗审查后收口。

### 8.1 验收 7 与验收 8 的定界（2026-11-14 审查返修回写）

原文第 7 条把 `{`、`}`、`"` 也列为禁止痕迹，与第 8 条「原样打印 `payload.structure.outline`」**字面冲突**：目录行的 `{起-止 子节数 规模}` 尾注与 search 锚点的 `{起-止}` 天然带花括号，剥掉它们就是重新设计格式——恰是第 8 条要防的。

**定界：第 8 条优先。第 7 条只查元数据字段名，不查内容字符。**

- 花括号与引号是**内容字符**，不是信封痕迹。outline 的尾注、search 的锚点行、以及正文里合法的 JSON 示例都会带它们。
- 早先实现曾对 section 查全套（含花括号与引号），那是**fixture 属性冒充行为属性**：既有 fixture 的正文恰好不含这些字符，所以断言绿；换一份正文带 JSON 示例的合法 Markdown，CLI 行为完全正确却会误红。
- "内容原样"由第 8 条的全等断言钉住，不需要第 7 条重复把守。

## 九、交付顺序

1. 本 DESIGN 获批准。
2. 实现最小闭环：参数解析 + 三个动作 + 退出码，含测试。（原「`-o`」已随 2026-11-16 改判移除。）
3. 同步 README（英文主档与中文副档）的 CLI 用法一节、PRD 交付面口径、AGENTS §2.2 的 CLI 只读说明。
4. 新建 IMPL，回填本 DESIGN 指针。
5. 独立审查、收口、台账归档。

## 十、2026-11-18 追加：对齐补两参 + 漂移守卫

2026-11-18 追加：MCP 后续新增了 outline 的 `include_hints` 与 search 的 `rank` 两个入参，CLI 侧按「参数与 MCP 入参一致，能复用直接复用」的立项口径补齐对应旗标：`--include-hints`（布尔开关，对应 `include_hints`）与 `--rank <bm25|structure>`（取值旗标，严格枚举对应 `rank` 的 `z.enum`），并把两值原样透传给同一 handler。为防此类缺口再次出现，新增漂移守卫 `tests/integration/cli-mcp-parity.test.ts`：用 `tools/list` 取三工具参数面，断言每个入参都有 CLI 形态映射、且每个非位置旗标都能被 CLI 解析器接受——MCP 将来加参而 CLI 未加会直接变红。落地记录见 [IMPL §十三](../tech/impl/20261114_IMPL_配套CLI与MCP能力对齐.md)。
