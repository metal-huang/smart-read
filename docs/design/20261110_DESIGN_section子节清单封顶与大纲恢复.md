# DESIGN：section 子节清单封顶与大纲恢复

> 日期：2026-11-10
> 交付状态：**已完结（2026-11-10）**；查证 `git log 693bc6d..aec4738` 与 `npm run check:full`。独立审查发现已复核修复。
> 实现记录：[IMPL section 子节清单封顶与大纲恢复](../tech/impl/20261110_IMPL_section子节清单封顶与大纲恢复.md)
> 范围：`smart_read_section` 的直接子节导航清单，以及 outline 对被截短子节的恢复路径。
> 方向裁定：采用「固定部分子节 + 机器可读截断信号 + 转 outline」；不采用 children 独立分页，也不采用超宽节直接省略整份 children。

## 一、问题与实测

`readSection` 当前对 `node.children` 全量 `map`。正文预算只限制 `content`，不限制 children 导航元数据；`payload.truncated` 也只描述正文窗口。因此短标题足够多时，即使每个字段都已有限长，条目数乘单条成本仍会越过整次响应 40 KB 闸。

2026-11-10 在主仓 HEAD `963ac21`、工作区干净时，直接经 `parseStructure → indexSections → readSection` 测得：

| 输入 | depth | children | payload UTF-8 字节 | 其中 children 数组字节 |
|---|---:|---:|---:|---:|
| 1 个父节 + 1000 个短子节 | 0 | 1000 | 93,775 | 93,504 |
| 同上 | 1 | 1000 | 112,993 | 94,148 |
| 1 个父节 + 50 个 6000 码位标题子节（出网标题按既有规则截短） | 0 | 50 | 53,934 | 53,663 |

结论：只设条数闸不能解决长标题子节的字节膨胀；条数与字节必须双闸先到先停。上述数值是本次设计基线，实现后以自动化测试的现测值为准。

## 二、目标与不做

### 目标

1. section 只交付直接子节清单的确定性前缀，普通宽度响应保持不变。
2. 清单截短与正文截断分别表达；调用方无需解析自然语言即可知道总数、是否截短以及从哪里转 outline。
3. 任一被 section 省略的直接子节都能经 outline 按文档序找到，包括大目录默认折叠线以下的超宽节。
4. children 不再能把整次 section 响应顶过 40 KB；对抗用例直接量真实工具响应，不只量内部数组。
5. 复用现有三工具、`outline_from_line` 与 `doc_version`，不增加第四工具或 children 专用分页状态。

### 不做

- 不新增 `children_offset`、`next_children_offset` 或 children 独立分页。
- 不改变 `content_offset`、正文预算、`children[].omitted` 的正文交付语义。
- 不处理 `heading` 入参长度；它是另一条低优先级匹配成本问题，不随本单元捆绑。
- 不改 search、CLI、跨文档检索、resources/prompts 或远程化。
- 不新增运行时依赖，不留 v1 发布前的兼容层。

## 三、section wire 契约

### 3.1 恒定回带的清单窗口字段

正常节与文头零散行读取都恒定回带以下三个字段：

```json
{
  "children": [],
  "children_total": 0,
  "children_truncated": false,
  "children_outline_from_line": null
}
```

字段语义：

- `children_total`：目标节在文档中的直接子节总数，与本次交付多少条无关；文头零散行恒为 0。
- `children`：实际交付的直接子节前缀，条目形状不变。
- `children_truncated`：是否因条数或字节闸而没有交付完整直接子节清单。
- `children_outline_from_line`：截短时等于目标节起始行，可直接作为 `smart_read_outline.outline_from_line`；未截短时恒为 `null`。它不是 children 专用游标，而是现有 outline 的入口坐标。

不变式：

```text
children.length <= children_total
children_truncated === (children.length < children_total)
children_truncated === true  ⇒ children_outline_from_line === line_range[0]
children_truncated === false ⇒ children_outline_from_line === null
```

不另加 `children_shown`：`children.length` 已是精确交付数；不另加 `children_remaining`：总数减交付数即可得到，避免同义字段互相漂移。

### 3.2 与正文截断严格分家

- `payload.truncated`、`remaining_bytes`、`next_content_offset` 继续只描述 `content`。
- `children_truncated=true` 不要求 `payload.truncated=true`，也绝不伪造 `next_content_offset`。
- 两种截断可以同时发生；此时正文续读 hint 与 outline 恢复 hint 都必须保留，谁也不许挤掉谁。
- `children[].omitted=true` 仍只表示该条子节的正文本次未交付或未完整交付。未进入 `children` 数组的子节由 `children_truncated` 表达，不补占位条目。

### 3.3 双闸与确定性前缀

新增常量：

| 常量 | 设计值 | 职责 |
|---|---:|---|
| `sectionChildrenMaxCount` | 50 | 直接子节清单条数上限 |
| `sectionChildrenMaxBytes` | 12,000 | 直接子节清单的 UTF-8 字节上限 |

算法：按文档序逐条加入，加入后会超过任一闸即停止；只交付前缀，不跳条、不抽首尾、不按标题长度排序。

字节尺使用 `Buffer.byteLength(JSON.stringify(children), "utf8")`，量实际出网数组，不用标题原文字符数估算。为保证 outline 与 section 对「这个父节是否会截短」有一致、与正文读取状态无关的判断，试算时把每条 `omitted` 保守置为 `false`；实际响应仍回带真实 `omitted`。`false` 的 JSON 形态不短于 `true`，所以真实数组不会反向越过试算闸值。

设计值依据：当前正文展开预算为 16,000B，children 另留 12,000B 后，整次 40,960B 闸仍给响应包装、路径、面包屑、hint/notices 与其他元数据留下余量。50 条是导航扫描宽度的产品上限，不是性能推算值。实现必须用真实 MCP 响应验证，不得仅凭两项预算相加宣称整次响应达标。

### 3.4 最终序列化回校（2026-11-10 独立审查补强）

§3.3 的原始 UTF-8 双闸只是第一层。引号、反斜杠与控制字符等正文经 JSON 转义后可能显著放大，响应包装、notices、hints 与路径解析 notice 也占字节，因此最终是否达标必须以**实际交付的完整 JSON 文本**再量一次，不能用原始正文与 children 预算相加代替。

最终超闸时只继续收紧正文窗口并重建整份 payload，不额外裁 children 前缀：

1. 每轮按当前正文原始字节、JSON 序列化字节与实际超额量缩小正文预算，直到最终响应不超过 40,960B。
2. 每轮都重新计算 `content_bytes`、`remaining_bytes`、`next_content_offset` 与 `children[].omitted`，并重建正文/子节两类 hint；不得只截字符串而保留旧账本。
3. children 前缀及其截短判定不再变化，避免与 outline 的共享折叠例外分叉。
4. 正文续读仍须满足段落边界、码点对齐、游标前进与无损拼接。最终只缩减本次窗口，不改变完整原文或下一页定位坐标系。
5. 候选响应均为纯构造，只有最终交付响应写一次遥测。
6. 若正文已缩到最小推进单元，固定包装仍无法入闸，则回 in-band 业务失败并指向 outline；不得静默越闸，也不得通过交付空正文配一个不前进的游标来假装成功。

## 四、outline 恢复路径与折叠例外

### 4.1 跳转方式

`children_truncated=true` 时：

- notice 用英文说明本次实际交付数、总数与触发的是条数/字节闸；两种闸同时以先撞到者为准。
- `next_actions_hint` 增加可直接照抄的现有调用：

```text
smart_read_outline(path=<同一路径>, outline_from_line=<目标节起始行>, doc_version=<同一版本戳>)
```

从目标节自身那一行开始，而不是从全文第一行开始，避免调用方在大文档里重新寻找父节。outline 各窗继续用既有 `next_outline_from_line + doc_version` 续读，版本不符仍走现有业务失败响应。

### 4.2 必须补上折叠例外

现行规模折叠在条目数超过 80 时默认只保留前两层。若只做 §三，第三层以下的超宽父节会出现：section 省略了部分直接子节，outline 又把这些子节整棵折掉，形成导航盲区。

因此折叠规则改为：

1. 默认保留前 `outlineFoldKeepLevels` 层的规则不变。
2. **额外保留规则**：无论父节处于多深，只要它的直接子节按 §3.3 同一双闸会被截短，就把它的全部直接子节纳入 outline 呈现序列。
3. 对这些直接子节的后代仍逐父节应用同一规则；不是把整棵深层子树无条件展开。
4. 判定复用同一个纯函数与同一份常量，禁止 outline 另写一份近似阈值。

由此保证：section 省略的每个直接子节都在 outline 呈现序列中，且可从父节起始行按文档序、经既有分页找到。

### 4.3 呈现元数据说真话

- `total_sections` 仍是全文真实节数。
- `form` 仍按是否真的省略条目决定 `tree` / `flattened`；折叠例外本身不新造档位。
- `folded_below_level` 仍报告默认折叠线，但 notice、工具描述与 README 必须补「会在 section 截短的超宽父节，其直接子节例外保留」，不能再说所有深层一律省略。
- 「先折叠、后截窗」「各窗拼接等于完整呈现序列」「游标就是源文件行号」三项既有契约不变。

## 五、普通行为与兼容边界

- `children_total <= 50` 且清单试算不超过 12,000B 时，children 数组逐条与现状一致，只新增三个窗口字段，不新增截短 notice/hint。
- depth=0、depth>0、`content_offset` 续读、`start_from_line` 中途入场都使用同一份直接子节导航前缀；清单不随正文页漂移。
- 文头零散行没有子节，仍回 `children=[]` 与上述零值字段。
- breadcrumb 不扩列全部兄弟；`section_id`、标题限长、定位匹配和版本戳规则均不变。
- 这是 v1 发布前的 wire 变更，直接更新 PRD、README 和工具描述，不提供旧响应模式开关。

## 六、实现落点与文档同步

预期实现面（动手前以现状为准）：

- `src/config.ts`：登记双闸常量与语义。
- `src/pipeline/sectionReader.ts`：生成确定性 children 前缀与三个窗口字段。
- `src/pipeline/outlineRender.ts`：共享截短判定并实现折叠例外。
- `src/router.ts`：增加实际截短 notice 与可照抄 outline hint，保留正文续读 hint。
- `src/server.ts`：更新 section 的 depth/children 说明及必要的 outline 折叠说明，继续受 description 双闸与 instructions 字符帽。
- `tests/unit/sectionReader.test.ts`、`tests/unit/outlineRender.test.ts`：纯函数边界与折叠恢复。
- `tests/integration/section-meta-budget.test.ts` 或同职责新集成文件：真实 MCP 响应字节、字段、notice 与 hint 回放。
- 同步 PRD 及修订历史、M2.5 DESIGN 的折叠规则、README 双档、本 DESIGN 的实现指针与新的 IMPL；受控文档不得引用本地待办载体。

不新增依赖。若触及性能守卫 import 图，按项目规定另跑 `npm run check:perf`。

## 七、验收口径

### 7.1 截短与字节闸

1. 1000 个短直接子节：只返回确定性前缀，`children_total=1000`、`children_truncated=true`、outline 入口等于父节起始行；真实工具整次响应不超过 40,960B。
2. 50 个长标题直接子节：即使条数未到 50，也能被字节闸截短；证明条数闸不能替代字节闸。
3. 恰好 50 条且字节未超：不截短；第 51 条触发条数闸。字节恰等于闸值可交付，再超 1B 截短。
4. 普通少子节文档：children 条目与旧行为逐项相同，无截短 notice/hint。
5. depth=0、depth=1、正文续读页上的同一节，children 前缀与窗口字段一致；正文 `truncated` 与 `next_content_offset` 的既有不变式不受影响。
6. 引号等 JSON 转义放大正文与 children/包装同时占预算时，逐页真实响应均不超过 40,960B；逐页字节账准确、游标前进、最终拼接与完整展开原文全等，候选响应不重复记遥测。

### 7.2 恢复与 hint 回放

1. 根层超宽节与第三层以下的超宽节各一份：从 `children_outline_from_line` 调 outline，逐页收集父节行号范围内的直接子节，结果与索引中的全部直接子节行号完全一致、不重不漏。
2. 非超宽深层父节仍按原规则折叠；折叠例外不得扩大成整树展开。
3. 同时发生正文截断与 children 截短时，两类 hint 都存在，并分别真实回放成功。
4. outline 续读继续使用同一 `doc_version`；旧戳仍按现有契约失败，不新增豁免。
5. h4 父节直接挂 h6 子节等合法跳级文档，恢复核对按索引中的直接子节行号集合，不得把直接子节误等同为相邻标题级。

### 7.3 演出与项目检查

- 先在旧实现上运行新增关键测试，确认 1000 短子节与深层折叠恢复用例会红，再实现至全绿；保留前后结果。
- 定向运行新增/修改测试，再跑 `npm run check`；触及条件门禁时跑 `npm run check:perf`，交付前跑 `npm run check:full`。
- 独立审查必须从真实响应与 outline 恢复路径反驳实现，不能只复述实现者测试。

## 八、否决方案

- **children 独立分页**：信息完整但新增游标、版本校验与多轮调用，超出本次所需复杂度，用户已否决。
- **超宽节直接省略整份 children**：实现更小，但每次超宽读取都丢失局部导航并多一次调用，用户已否决。
- **只设条数闸**：2026-11-10 的 50 个长标题子节实测已证明仍会越闸。
- **只加 notice/hint、不处理折叠例外**：深层被省略子节会在 outline 中不可达，属于假闭环。
