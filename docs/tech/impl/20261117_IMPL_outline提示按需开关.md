# IMPL：outline 教学样例改按需开关 include_hints

> 日期：2026-11-17 · 对应 DESIGN：[20261117_DESIGN_outline提示按需开关](../../design/20261117_DESIGN_outline提示按需开关.md)（主仓 `3088ab7`，用户 2026-11-17 批准实现）
> 范围：`smart_read_outline` 新增一个可选布尔参数 `include_hints`（默认 `false`）。默认 `next_actions_hint` 不附固定教学样例（section 样例 + search 样例，及大纲窗无条目时的 search 样例），功能型 hint（续读游标、frontmatter 补取、折叠展开）无条件保留，功能 hint 都没有时 `next_actions_hint` 整体省略；`include_hints: true` 时两条教学样例逐字出现。只作用于 outline，不动 section/search 的 hint 内容，不改任何 hint 内容正确性，不加跨调用状态，不动 CLI，不改首窗 format notice。

## 一、落地清单

| 文件 | 改动 |
| :--- | :--- |
| `src/types.ts` | `OutlineArgs` 增加 `include_hints?: boolean`（含语义注释） |
| `src/router.ts` | `OutlineResponseInput` 增加 `includeHints?: boolean`；`outlineEnvelope` 把 `outlineHints` / `searchHint` 两条教学样例的 push 收进 `if (includeHints)`；`next_actions_hint` 由 `hints.length > 0 ? hints : undefined` 决定，空则整体省略；`handleOutline` 从 `args.include_hints === true` 取 `includeHints`，经 `build()` 的 `outlineEnvelope(... includeHints)` 透传 |
| `src/server.ts` | outline 的 `properties` 增加 `include_hints`（`type: boolean, default: false`）与英文参数描述；`argsSchema` 增加严格布尔 `z.boolean().optional()`；工具级描述补一句「默认不附教学样例、传 true 追加可抄样例」 |
| `tests/smoke/handshake.test.ts` | 参数计数 16→17；`propsOf` outline 加 `include_hints`；参数契约表补 `include_hints`；「16 处」改「17 处」；S5/S6 的首窗下钻样例用例改传 `include_hints: true` |
| `tests/integration/outline-include-hints.test.ts` | 新增：默认不附样例（普通文档整体省略）、`include_hints: true` 逐字两条、truncated/folded/frontmatter 三种功能 hint 两取值都在、首窗 format notice 两取值都在 |
| `tests/integration/hint-replay.test.ts` | 「目录首窗的下钻 hint」用例改传 `include_hints: true`（该用例验证的是样例本身） |
| `tests/integration/stdio-error-hook.test.ts` | 反斜杠 path 印刷用例改传 `include_hints: true`（该用例验证 hint 内 path 的正斜杠化，默认档此时无 hint） |

`AGENTS.md` 未硬编码参数数量（§2.1 只钉工具集三件套），无需改动。

## 二、关键实现裁定

### 2.1 教学样例一个开关管住「section + search + 空目录 searchHint」

DESIGN §四-2 明确「不附固定教学样例（即现 `outlineHints` 的 section 样例与 search 样例，及 entries 为空时的 `searchHint`）」。三条都是「抄去调用」性质的教学样例，同属一个 `if (includeHints)` 分支：有目录条目时 push `outlineHints(...)`（section 样例 + search 样例），无条目时 push `searchHint(...)`。

### 2.2 功能型 hint 无条件保留

`outlineFromLineHint`（truncated 时）、`pushFrontmatterHint`（frontmatter 未交付/超限时）、`unfoldHint`（折叠时）三条在 `if (includeHints)` 之外，与开关无关。DESIGN §七-3 与验收 3 由此闭合：两取值下 truncated 带续读游标、折叠带展开、frontmatter 未交付带补取。

### 2.3 关掉教学样例且无功能 hint ⇒ 整体省略，不回流空数组

`buildEnvelope` 对 `nextActionsHint !== undefined` 才写字段；若把空数组传进去会得到 `next_actions_hint: []`（字段在、白占位）。故 `outlineEnvelope` 传 `hints.length > 0 ? hints : undefined`，真正「省到底」。普通无 frontmatter / 未截断 / 未折叠的文档，默认档此字段整体缺席。

### 2.4 首窗 format notice 不动

`notices`（含 `Outline format: ...`）与 hint 组装完全分离，本开关只碰 `hints`，两条取值下首窗 format notice 都在。

### 2.5 工具级描述补一句，仍守双闸

裁定 33 要求工具 description 以 WHEN/优先性为主；本开关是填参契约，主体落在参数 description。但冷启动不再有固定样例兜底，工具级描述需要一句话告诉模型「默认不附、需要可抄样例传 true」，故在既有的「Responses carry ...」句后补一句。实测工具级 1384 码元 / 1393 字节，双闸内（见 §三）。

## 三、参数与工具描述长度（实测）

测量时间 2026-11-17（工作区 HEAD `3088ab7` + 本 IMPL 改动未提交状态）；用真实 `tools/list`（`InMemoryTransport` + `createSmartReadServer`）逐条量 `description.length`（UTF-16 码元）与 `Buffer.byteLength(..., "utf8")`。

工具级（双闸：1500 码元 / 1900 字节）：

| 工具 | 码元 | 字节 | 判定 |
| :--- | ---: | ---: | :--- |
| smart_read_outline | 1384 | 1393 | 通过（本轮补一句默认不附样例） |
| smart_read_section | 1330 | 1339 | 通过 |
| smart_read_search | 1368 | 1376 | 通过 |

参数级（闸：1900 字节，共 17 个；此处列 outline 的 5 个）：

| 参数 | 字节 |
| :--- | ---: |
| outline.path | 373 |
| outline.outline_from_line | 163 |
| outline.doc_version | 197 |
| outline.frontmatter_raw | 480 |
| outline.include_hints | 483 |

全部 ≤ 1900，通过。

## 四、验收实测（两态）

真实 `tools/list` + `InMemoryTransport` 调用，fixture 为测试内临时文档：

| 场景 | include_hints 不传 / false | include_hints: true |
| :--- | :--- | :--- |
| 普通文档（无功能 hint） | `next_actions_hint` 整体省略（undefined），无 section/search 样例 | 恰好两条教学样例，逐字与开关前一致 |
| truncated 文档 | 含续读游标 `outline_from_line`，无样例 | 含续读游标 + 两条样例 |
| 折叠文档 | 含展开 hint，无样例 | 含展开 hint + 两条样例 |
| frontmatter 未交付 | 含 `frontmatter_raw=true` 补取 hint，无样例 | 含补取 hint + 两条样例 |
| 首窗 format notice | 在 | 在 |

## 五、验证命令

- `npx vitest run tests/integration/outline-include-hints.test.ts tests/smoke/handshake.test.ts`：通过。
- `npx vitest run`（全量）：60 文件、909 通过、8 跳过（含本改动新增用例）。
- `npm run check` / `npm run check:perf` / `npm run check:full`：见交付报告与 git log。

## 六、未做 / 边界

- 不改 section/search 的 hint（本轮只聚焦被反馈的 outline）。
- 不删、不改任何 hint 内容；`include_hints: true` 时样例逐字与今天一致。
- 不改首窗 format notice。
- 不加任何跨调用状态、不动 CLI。

## 七、审查收口（2026-11-17）

- **跨模型独立审查（GLM，独立于实现方 DeepSeek）**：放行。无 P0、无 P1。
- **1 条 P2（记档不改）**：`entries.length === 0` 的 `searchHint` 分支无直接实测。该分支与 section/search 教学样例同处一个 `if (includeHints)` 内，结构上受同一开关闸保护，风险极低，本轮不改。
- **独立复跑**：审查侧独立复跑定向测试与 `npm run check:fast`，结论与实现方一致——默认省略样例、`include_hints: true` 逐字一致、功能型 hint 两态都在、section/search 零误伤、参数计数 17、工具级/参数级双闸全绿，全量测试通过（数量见 §五）。

## 八、A/B 冷启动实测：去掉教学样例对调用成功率的影响（2026-11-17）

用户要求用真实 Agent 验证「默认不发样例后，调用成功率是否受影响」。用 `bench/eval/cold-start.ts` 跑真实 Claude CLI agent，语料 `<local-corpus>`，9 个用例；A 臂=新版（默认无样例，HEAD `dc6bbf7`），B 臂=旧版（有样例，worktree `3088ab7`）。每臂 `--max-budget-usd=1.00 --timeout-ms=180000`，9/9 无超时无超预算，两臂均 exit 0。

先验证自变量真实生效：同一用例 outline 响应的 `next_actions_hint`，B 臂含两条教学样例（section+search），A 臂只剩功能 hint、两条样例缺失——证明 `include_hints` 默认 false 确已生效。

结果（9 用例）：

| 指标 | A 新版（无样例） | B 旧版（有样例） |
| --- | --- | --- |
| 首次调用合法率 firstCallLegal | 9/9 | 9/9 |
| 首次命中证据节 firstSectionHit | 9/9 | 9/9 |
| 链路可用 chainUsable | 9/9 | 9/9 |
| 结果成功 resultSuccess | 9/9 | 9/9 |
| 平均调用次数 | 3.00 | 2.89 |

**结论**：本次未观察到成功率下降——四类指标两臂均 100%，真实 Agent 拿到无样例响应仍 100% 首次调对、命中证据、答出；唯一差异是调用次数（旧版合计少 1 次）。

**证据边界（务必如实）**：n=9、每臂单次、无重复，样本极小，单题翻转即 11 个百分点；只能说「本次未观测到下降」，不能断言两臂等价，也不能外推到其他语料/模型/长文档。「结果成功」按 Claude CLI result 成功产出答案计，非语义判分；最接近答案正确性的代理是 `firstSectionHit`/`evidenceHit`，两臂均 9/9。

产物见 `bench/out/cold-start-2026-11-17T13-08-00-959Z/`（新版）与 `bench/out/cold-start-2026-11-17T13-10-11-782Z-oldhints/`（旧版，`bench/out/` 属 gitignore）。
