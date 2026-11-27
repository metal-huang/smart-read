# DESIGN：从 wire 去掉 section_id（内部索引保留）

> **交付状态：已完结，定稿日期 2026-11-27。** 查证：`git log bbaf78f..61d60f5`（设计 `bbaf78f` + 补依据 `bb49057` / 实现 `b193714` / P2 订正 `61d60f5`）；定向测试 `tests/integration/m2-actions.test.ts`；`npm run check:fast`。
> 日期：2026-11-27 · 状态：**已实现并审查收口（2026-11-28）**。跨模型独立审查（GLM）放行，无 P0/P1，2 条 P2 已在 `61d60f5` 处置，收口记录见落地记末尾。
> 范围：`payload.section_id` 与 `children[].section_id` 不再回带。内部 `p.index`、tags 键、paragraph_map 缓存键、search 桶 id 一律不变。
>
> **实现记录**：[IMPL 去掉 wire 上的 section_id](../tech/impl/20261127_IMPL_去掉wire上的section_id.md)（字节前后对照、常量重标依据、测试改动清单、验收对照、未验项）。本文只留方案与裁定，落地细节不并回本文。

## 一、问题（2026-11-27 实测与查证）

1. **它对 Agent 无用**：入参只接受 `heading` / `section_line`；`README §3` 自己写着「`section_id` is for cross-reference only and is never an entry point」。裁定 25（2026-09-27）已把 breadcrumb 从 id 换成 `{line, upto, title}`，理由原文：「拿着 id 调不了 section」。
2. **它很贵**：`config.ts` 注释记「6000 码位标题带出 18 KB 的 id（payload.section_id 与 children[].section_id 双双回带）」，`sectionIndexer.ts` 注释记「响应 bytes 一半是它们」。实测一节（5 个子节）：children 共 1740 B，其中 `section_id` 每条约 60–100 B，5 条约 300–500 B；单条最长见 87 字符。
3. **收益方向与近期工作一致**：本轮已做「减体积」多条（include_hints 默认关、frontmatter 按需、预算双闸）。

## 二、契约变更

- **去掉**：`payload.section_id`、`payload.children[].section_id`。
- **保留**：内部 `ParsedDoc.index`（section_id → 节点）、tags 键、`paragraphMapCache` 键、`SearchSectionDoc.id`、`SectionHandle`（本就是 line/upto/title，无 id）。
- **不新增**任何字段替代它。定位凭据仍是 `heading` / `section_line`（不变）。
- **为什么不提供替代**（2026-11-27 用户判断）：`section_id` 本身就是**由标题路径确定性拼出来的**（`s-根--子--孙` + 同名去重后缀 + 120 码位截断）。任何调用方若真需要这样一个标识，拿目录里的标题链**自己拼即可**，无需服务端回带。反过来说，服务端回带的那个 id 因为内嵌去重后缀与截断规则，**调用方自己拼反而拼不出同样的串**——所以它不但无用，还可能是误导源。故直接移除，不给替代字段。
- `payload.section_id` 为 null 的语义（文头零散行/preamble）随之消失——该区域本就靠 `section_path: null` + notices 表达，不损失信息。

## 三、`sectionEnvelopeBytes` 重标

`CONFIG.sectionEnvelopeBytes = 2000` 由逐字段拆解算得：`children 755 + next_actions_hint 491 + 顶层 340 + breadcrumb 242 + section_path/section_id 160`。去掉 id 后该和变小，必须**实测重标**（不许拍脑袋）。**落地值 1500**（重算 1,988 → 1,513 取整），实测依据与逐字段重算过程见 [IMPL §三](../tech/impl/20261127_IMPL_去掉wire上的section_id.md)。

- 实测方法：对真实语料跑 section，逐字段统计 `JSON.stringify(payload)` 各字段字节，重算信封固定开销。
- 该值影响 outline 里「读超过约 N 节不如整读」的盈亏提示（k\*），重标后 PRD/README 中出现的示例数字需同步（示例里的数字若为易腐值，改为不写死或注明标定日期）。
- 重标须在 IMPL 记录：旧值、新值、实测依据、影响到的文案。

## 四、影响面

- `src/pipeline/sectionReader.ts`：`SectionPayload` 类型去掉 `section_id`；`childrenWire` 每项去掉 `section_id`；preamble 分支的 `section_id: null` 一并去掉。
- `src/pipeline/outlineRender.ts`：`outlineRender` 产出的 children 结构若含 id，同步去掉（注意它同时服务 outline 内部用途，须区分「内部结构」与「wire 结构」）。
- `src/types.ts`：wire 侧类型去掉该字段；内部 `IndexedNode.id` **保留不动**。
- `src/config.ts`：`sectionEnvelopeBytes` 重标 + 注释更新（原拆解式要改写，不能留旧算式）。**已落地：2000 → 1500**，注释里换成新拆解式。
- 测试（15 个文件提到 section_id）：逐条判断是「内部 id 断言」还是「wire 断言」。**内部不动；wire 断言改为断言该字段不存在**（如 `expect("section_id" in payload).toBe(false)`），并保留「preamble 时 section_path 为 null」这类真语义断言。逐文件判定见 [IMPL §四](../tech/impl/20261127_IMPL_去掉wire上的section_id.md)。
- 文档：README 双档 §3（响应字段清单、§3.2/§3.3 相关句、240 行附近「cross-reference only」整句改写为「已移除」）、PRD 相应、新 IMPL。

## 五、不做

- 不改内部 id 生成规则（`sectionIndexer` 的 slug + 去重后缀），不改 `sectionIdSlugMaxChars`（内部仍用它限长）。
- 不改 breadcrumb（早已是 line/upto/title）。
- 不改 `children` 其它字段（title/line/size_bytes/omitted）、不改预算闸与截断契约。
- 不动 search 命中格式（本就不印 id）。
- 不加新字段替代。

## 六、验收

1. outline / section 响应里**不存在** `section_id`（顶层与 children 均无）；`section_path`、`breadcrumb`、`line_range`、`children` 其它字段照旧。
2. 文头零散行（preamble）响应：无 `section_id`，`section_path` 仍为 null。
3. **定位能力零退化**：`heading` / `section_line` 定位、同名节序号、第四级剥尾注、search 命中下钻，全部回归通过。
4. 同文档 section 响应字节数**实测下降**（有前后数字，进 IMPL）。
5. `sectionEnvelopeBytes` 重标后，outline 的盈亏提示数字随之更新且自洽（有测试或实测核对）。
6. `check` / `check:perf` / `check:full` 全绿；跨模型独立审查后收口。

## 七、风险与如实声明

- **破坏性契约变更**：若外部有调用方把 `section_id` 存下来做交叉引用，升级后会拿不到。缓解：它从来不能当入参（README 已明示），所以「存下来也没法用」；在 README 修订说明里点名此变更与日期。
- 若实现中发现某条测试/bench 依赖 wire 的 id（而非内部 id），如实报告并按「改断言」处理，不得为了省事保留字段。

## 八、交付顺序

1. 本 DESIGN 获批准。
2. 实现（去字段 + 重标常量 + 测试调整）+ 文档同步。
3. 新建 IMPL（含字节前后对照、常量重标依据）。
4. 跨模型独立审查、收口、台账归档。
