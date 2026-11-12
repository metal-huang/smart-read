# IMPL：section 子节清单封顶与大纲恢复

> 日期：2026-11-10
> 方案：[DESIGN section 子节清单封顶与大纲恢复](../../design/20261110_DESIGN_section子节清单封顶与大纲恢复.md)
> 状态：**已完结（2026-11-10）**；独立审查发现已复核修复，主会话复跑关键测试并通过，全量验证见 §六。

## 一、落地行为

1. `section` 的正常节响应恒定新增 `children_total`、`children_truncated`、`children_outline_from_line`；文头零散行分别回 `0 / false / null`。`children` 仍是原有条目形状，只按文档序交付前缀。
2. `src/config.ts` 登记 `sectionChildrenMaxCount=50` 与 `sectionChildrenMaxBytes=12000`。共享纯函数 `capSectionChildren` 逐条试加：条数先到 50 或 `Buffer.byteLength(JSON.stringify(children), "utf8")` 先超 12000 即停。试算的整份前缀（不只当前候选条）统一 `omitted=false`，实际交付保留正文状态产生的真值；另有 1B 边界回归防止前一条为 true 时 section/outline 判定分叉。
3. 截短时 `children_outline_from_line` 等于目标节起始行。英文 notice 报告实际 shown/total 与 count/bytes 中先撞的闸；router 追加同路径、同 `doc_version` 的 `smart_read_outline(outline_from_line=...)` hint。正文续读 hint 不因这条新增 hint 被替换。
4. `payload.truncated`、`remaining_bytes`、`next_content_offset` 仍只描述 content；`children[].omitted` 仍只描述已交付条目对应的正文是否完整交付。
5. 大目录仍先形成呈现序列再截窗。规模折叠时逐父节调用同一个 `capSectionChildren`：会截短直接子节的父节，其全部直接子节进入呈现序列；不可见父节也继续遍历，以便发现更深超宽父节。每个后代独立判定，不整棵展开。
6. outline 的折叠 notice、三工具描述与双档 README 说明上述例外；`total_sections`、`form`、`folded_below_level`、行号游标和各窗拼接规则未改。

## 二、旧实现红灯证据

2026-11-10 先在旧产品实现（主仓 HEAD `693bc6d`，仅加入回归测试、尚未改产品代码）运行：

```text
npx vitest run tests/integration/section-children-window.test.ts tests/unit/outlineRender.test.ts -t "1000 个短直接子节|第三层超宽父节"
```

结果为两条预期失败：

- 1000 个短直接子节的真实 MCP 文本响应为 **106215B**，断言 `<=40960B` 失败。
- 第三层超宽父节的 51 个直接子节没有全部进入 outline，`every(child => presented.has(child.id))` 得到 false。

未修改断言来迁就旧实现；完成产品实现后原命令两项转绿。

## 三、现测与回放证据

2026-11-10 在当前实现工作区实测：

- 同一 1000 短子节真实 MCP 调用为 **6297B**，交付 50 条，`children_total=1000`、`children_truncated=true`、outline 入口为父节第 1 行。一次性计量脚本在本地忽略的 `tests/.tmp/` 执行后已删除，不进交付文件清单。
- 50 个长标题在条数未到 50 时由字节闸截短；恰好 50 个短子节不截短，1000 条用例覆盖超过 50 后的条数闸；共享纯函数验证字节恰等于 12000 可交付、超 1B 截短。
- 普通少子节无 children 截短 notice/hint；文头零散行零值字段齐全。
- 根层 1000 子节与第三层 51 子节均从 `children_outline_from_line` 逐页调用真实 outline，收集行号后与索引中的全部直接子节逐一相等；非超宽深层父节的子节仍不呈现。
- 双截断文档同时保留 content offset 与 outline 两类 hint，并分别真实回放成功；depth=0、depth=1 与 content_offset 续读页的清单前缀及窗口字段一致。

验证命令：

| 命令 | 结果 |
| --- | --- |
| `npx vitest run tests/integration/section-children-window.test.ts tests/unit/outlineRender.test.ts tests/unit/sectionReader.test.ts tests/smoke/handshake.test.ts` | 通过 |
| `npx prettier --check`（全部改动产品/测试/度量文件） | 初跑指出两份新改测试需格式化；格式化后通过 |
| `npm run typecheck` | 通过 |
| `npm run check` | 最终通过全部检查项 |
| `npm run check:perf` | 最终通过全部确定性、冷启动与稳态检查项 |
| `npm run check:full` | 最终通过构建、knip、全量测试及完整性能守卫 |

门禁过程记录：section 工具描述首次增至 1640 码元，触发既有 1500 码元上限；精简描述后复验通过，未提高阈值。顺序分页测试的 lint 警告通过带理由的局部规则说明处理，并移除所触测试的一处冗余断言，警告总数未放宽基线。`wide.single_section_body_bytes` 因三个恒定窗口字段从旧标定 437B 来到本次实测 517B，超过 480B 上限；这是已批准 wire 契约的直接结果，故在 `bench/verify-perf.ts` 将上限调为 570B 并记录日期与原因，最终性能守卫通过。

## 四、文件清单

产品代码：

- `src/config.ts`
- `src/pipeline/sectionReader.ts`
- `src/pipeline/outlineRender.ts`
- `src/router.ts`
- `src/server.ts`

性能基线：

- `bench/verify-perf.ts`（仅按上述契约新增字段的实测水位校准）

测试：

- `tests/unit/outlineRender.test.ts`
- `tests/integration/section-children-window.test.ts`（新增）

文档：

- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md`
- `docs/prd/20260914_PRD_修订历史.md`
- `docs/design/20260921_DESIGN_token经济与结构保真修订.md`
- `docs/design/20261110_DESIGN_section子节清单封顶与大纲恢复.md`
- `README.md`
- `README.zh-CN.md`
- 本 IMPL

未新增工具、入参、children 专用游标或运行时依赖；未处理 heading 入参限长及其他方案外方向。

## 五、OCR 预审复核修复（2026-11-10）

OCR 状态为 `partial`：`outlineRender.ts` 与 `sectionReader.ts` 超时，本轮不是完整独立审查；第二棒仍须重新覆盖这些文件。原实现代理恢复通道不可用，由继承主会话上下文的同棒代理复核。四条发现全部认同并修复，无扩大范围：

1. **model-visible 阈值与 CONFIG 同源**：`5f2b328` 的 initialize instructions 实际没有 50/12000；硬编码位于 outline 工具描述、section 工具描述和 depth 参数描述。三处分别改取 `CONFIG.outlineFoldKeepLevels`、`sectionChildrenMaxCount`、`sectionChildrenMaxBytes`，handshake 以 CONFIG 现值断言真实 tools/list 输出，既有 description 双闸测试继续通过。
2. **recovery hint 提前**：由原末尾 append 改为插入尾随 `smart_read_search` 前；正文 content continuation 与 start_from_line 提示优先级不变。普通超宽与双截断用例都断言 recovery 位于 search 前，双截断另断言 content offset 仍排第一，原有真实回放保持通过。
3. **notice 主语明确**：`when section would truncate` 改为 `when smart_read_section would truncate`，深层折叠例外测试钉住工具名。
4. **常量取值依据**：`src/config.ts` 补记 50 是产品导航扫描宽度，12000 与 16000 正文预算并存时为 40960 整响应闸内其他字段留余量。

验证：定向 `npx vitest run tests/smoke/handshake.test.ts tests/integration/section-children-window.test.ts` 两文件全部通过，包含 tools/list description 双闸、CONFIG 插值、hint 顺序与回放断言；`npm run check` 全部检查项通过；`npm run check:perf` 的确定性、冷启动与稳态检查全部通过。

## 六、独立对抗审查复核修复（2026-11-10）

第二棒全新独立审查结论为 P0=0、P1=1、P2=1，初审不放行。实现侧两条均认同，无驳回项。原实现代理恢复通道不可用，本棒仍由继承主会话上下文的实现侧代理延续，未把 OCR 或本棒误当独立审查。

### P1：JSON 转义与包装叠加后突破整次响应闸

**旧实现红灯**：在当前 HEAD `c1e3791` 固化审查反例——根标题后直接跟 20000 个引号，再接 50 个各含 300 个引号的 h2 子标题，`depth=1` 真实 MCP 文本为 **45337B**，超过 40960B；跳级恢复用例同批得到空清单。失败命令：

```bash
npx vitest run tests/integration/section-children-window.test.ts -t "JSON 转义放大|h4 父节"
```

根因是正文原始 UTF-8 预算与 children 预算各自独立，未计 JSON 转义、响应包装和 hints/notices；中文双截断用例没有覆盖转义放大。

**修法**：`readSection` 增加仅供回校使用的正文预算形参；正常 section 出口以包含锚定 notice 的最终 JSON 为准回校。超闸时按正文原始字节、序列化字节与实际超额量迭代收紧正文，重新生成整份 payload、字节账、游标、omitted 与 hints；children 前缀不再裁。候选用 `buildEnvelope` 纯构造，最终响应才调 `recordEnvelopeMetric` 一次。至多八轮比例收紧后仍未入闸则试最小预算；固定包装仍超闸时回 in-band 业务失败，不交付越闸响应或零推进游标。设计口径已回写 DESIGN §3.4。

**修复后实测**：同一真实首屏 **40958B**，当时顶层 `envelope.size_bytes=39831`（2026-11-12 该字段改名 `payload_bytes`，数值仍是 payload JSON 字节）；正文原始字节从 16000 收紧到 **13800**，`remaining_bytes=22341`、`next_content_offset=13800`；children 保持 **23 条 / 11880B**，未二次截短。逐页真实 MCP 续读均不超过 40960B，`content_bytes` 与 `remaining_bytes` 逐页精确相等，游标严格前进，最终拼接与完整 depth=1 原文全等；每次调用只增加一条 section 遥测，outline 恢复 hint 回放成功。

### P2：恢复测试误把直接子节等同相邻标题级

`collectDirectChildren` 原以 `entry.level === parent.level + 1` 过滤，h4 父节直接挂 h6 子节时会漏报。现改为以索引 `parent.children` 的起始行集合核对，并新增 h4→h6、51 个直接子节的真实恢复用例；全部子节逐页找全，不重不漏。

### 本棒验证

- `npm run typecheck`：通过。
- `npx vitest run tests/unit/sectionReader.test.ts tests/integration/m2-actions.test.ts tests/integration/p4-start-from-line.test.ts tests/integration/ruling30-cas-stamp.test.ts tests/integration/section-children-window.test.ts`：通过，覆盖正文续读、start_from_line、版本戳、最终字节闸与跳级恢复。
- `npm run check`：全部 11 项通过。首次因新增两条 lint 警告失败，随后拆分候选构造/hint 函数与测试分组，未放宽基线，复跑通过。
- `npm run check:perf`：22 项确定性断言、5 项冷启动带宽、6 项稳态带宽全部通过。
- `npm run check:full`：全部 13 项通过，含构建、knip、全量测试与完整性能守卫；lint 为 0 error、124 warning，未超过既有上限。
