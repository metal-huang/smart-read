# IMPL：在 depth 参数描述里公开单次正文预算字节数

> 日期：2026-11-15 · 性质：小改（参数描述一处 + 对应测试 + PRD 口径同步）
> 范围：`smart_read_section` 的 `depth` 参数 description 把单次正文预算的具体字节数交付给 Agent。程序行为、CONFIG 值、截断逻辑、响应字段、hint、目录行、工具级 description 均不动。

## 一、拍板理由

用户 2026-11-15 拍板：把单次正文预算的具体字节数写进 `depth` 参数描述，让 Agent 能自己算这次调用会不会截断。**这是给事实，不是替 Agent 决策**——Agent 拿到字节数后可自行判断一次读完还是分几跳，工具不因此改变任何截断或交付行为。

此前 `depth` 描述只说"Expansion is budget-capped and truncates in document order"，Agent 不知道预算多大，无法预判是否会截断、大概几跳读完。把两个预算数写进参数描述，等于把"会话成本模型"的输入交给 Agent。

## 二、改动点

| 文件 | 改动 |
| :--- | :--- |
| `src/server.ts` | `smart_read_section.depth.description` 增写一句：`depth=0` 单次最多约 `${CONFIG.sectionByteBudget}` 字节直接内容；`depth>=1` 展开总量约 `${CONFIG.depthByteBudget}` 字节；超出按文档顺序截断并回 `next_content_offset` 续读。数字全部用模板字符串从 `CONFIG` 插值，无第二份字面量。 |
| `tests/smoke/depth-budget-description.test.ts` | 新增专用用例：读真实 `tools/list`，断言 `smart_read_section.depth.description` 含 `about ${CONFIG.sectionByteBudget} UTF-8 bytes of direct content`、含 `about ${CONFIG.depthByteBudget} UTF-8 bytes`、含 `next_content_offset`。用 `CONFIG` 的字符串形式，不硬编码 6000/16000。单独成文件而非并入 `handshake.test.ts`：后者已达 `max-lines` 500 计数边界，新增代码行会多出一条 `max-lines` 警告把 lint 棘轮打红。 |
| `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` | §3.1.2 的 `depth` schema 描述同步写入口径并注日期（2026-11-15）：depth=0 约 6000 字节、depth>=1 约 16000 字节、超预算回 `next_content_offset`。PRD 原有单节预算口径（§AC 6000 字节、depth 16000 字节）不变。 |

新增/删除参数：无。新增工具：无。新增依赖：无。`CONFIG.sectionByteBudget`（6_000）与 `CONFIG.depthByteBudget`（16_000）取值未改。

**语义核对（读源码确认，未改）**：`src/router.ts:1329` 与 `src/pipeline/sectionReader.ts:248` 均按 `depth > 0 ? CONFIG.depthByteBudget : CONFIG.sectionByteBudget` 取正文预算。故描述里"depth=0 上限约 sectionByteBudget、depth>=1 总预算约 depthByteBudget"与真实行为一致。

## 三、描述长度实测

工具级双闸：≤1500 UTF-16 码元 **且** ≤1900 UTF-8 字节；参数级只守 ≤1900 UTF-8 字节。测量方式：`InMemoryTransport` 真实 server 握手后读 `tools/list`，逐条 `Buffer.byteLength(desc,"utf8")`。测量时间 2026-11-15（Asia/Shanghai），工作区为本改动后的状态。

**三个工具 description**

| 工具 | 码元 | 字节 | 码元闸(1500) | 字节闸(1900) |
| :--- | ---: | ---: | :---: | :---: |
| smart_read_outline | 1221 | 1230 | 过 | 过 |
| smart_read_section | 1287 | 1296 | 过 | 过 |
| smart_read_search | 1368 | 1376 | 过 | 过 |

**十四个参数 description**（均只受 1900 字节闸）

| 参数 | 码元 | 字节 |
| :--- | ---: | ---: |
| smart_read_outline.path | 373 | 373 |
| smart_read_outline.outline_from_line | 163 | 163 |
| smart_read_outline.doc_version | 195 | 197 |
| smart_read_section.heading | 646 | 646 |
| smart_read_section.section_line | 331 | 331 |
| smart_read_section.doc_version | 296 | 296 |
| **smart_read_section.depth** | **640** | **640** |
| smart_read_section.content_offset | 191 | 191 |
| smart_read_section.start_from_line | 329 | 329 |
| smart_read_section.path | 446 | 446 |
| smart_read_search.query | 132 | 132 |
| smart_read_search.path | 367 | 367 |
| smart_read_search.limit | 249 | 249 |
| smart_read_search.context | 184 | 184 |

`depth` 描述改动前 451 字节 / 451 码元，改动后 640 字节 / 640 码元，距 1900 字节闸仍余约 1260 字节。全部 17 条均在闸内，双闸绿。

## 四、巨节实测对照

目的：确认 `depth=0` 与 `depth=1` 的实交 payload 与描述里的两个数字在语义上一致（预算为上限；超出即 `truncated=true` 且回 `next_content_offset`）。

### 4.1 等价构造巨节（直接内容 > 6000 字节，子树 > 16000 字节）

`.tmp/giant-section.md`：源文件 34350 字节；根 `## 巨节` 直接内容 15438 字节，下挂 3 个 `### 子节`（每节约 6000 字节）。`section_line=1`，`doc_version="unverified"`：

| 调用 | direct_bytes | subtree_bytes | content_bytes（实交） | truncated | next_content_offset | payload_bytes |
| :--- | ---: | ---: | ---: | :---: | ---: | ---: |
| depth=0 | 15438 | 34350 | **5930** | true | 2052 | 6642 |
| depth=1 | 15438 | 34350 | **15870** | true | 5500 | 16664 |

对照：depth=0 实交 5930 ≤ 6000（sectionByteBudget），超出的正文被截断并给游标；depth=1 实交 15870 ≤ 16000（depthByteBudget），同样截断给游标。两者都印证描述里"上限约 N 字节、超出即截断回 next_content_offset"的语义。实交数略低于上限是段落边界回退所致（切点落在最近 `\n\n`），预算永远是上限而非保底。

### 4.2 真实文档巨节（`.session/结构审查_Agent_2026-10-04_21-35.md` 第 42 行节）

该节 `### **Assistant**` 跨 42–2929 行，子树 259323 字节，但直接内容仅 19 字节（正文全在子节里）。结果：

| 调用 | direct_bytes | subtree_bytes | content_bytes（实交） | truncated | next_content_offset | payload_bytes |
| :--- | ---: | ---: | ---: | :---: | ---: | ---: |
| depth=0 | 19 | 259323 | 19 | false | null | 9950 |
| depth=1 | 19 | 259323 | 12582 | true | 8758 | 23323 |

该节 depth=0 直接内容只有 19 字节，远未触及 6000 字节上限，故不截断（`truncated=false`、无游标）；depth=1 展开子树超 16000 字节，实交 12582（同样受段落边界回退），`truncated=true` 并回 `next_content_offset=8758`。与描述语义一致，且顺带说明"纯容器章节 direct≈0"的真实形态。

## 五、未做项

- 未改 `CONFIG` 任何取值（`sectionByteBudget` 仍 6_000、`depthByteBudget` 仍 16_000）。
- 未改截断逻辑、响应字段、`next_content_offset` 行为、hint 文案、目录行。
- 未改工具级 description（1500 码元 / 1900 字节双闸原样）。
- 未新增参数、工具、依赖。
- `README.md` / `README.zh-CN.md` 已有同值（单节 6000 字节、depth 展开 16000 字节），核对一致，未改。
- 未把参数描述搬到别处，`depth` 描述仍只在 `src/server.ts` 一处维护。

## 六、检查结果

2026-11-15 本机（Asia/Shanghai）实测，均绿：

| 命令 | 结果 |
| :--- | :--- |
| `npm test -- tests/smoke/handshake.test.ts` | 25 passed |
| `npm test -- tests/smoke/depth-budget-description.test.ts` | 1 passed |
| `npm run check` | 全部 11 项通过 |
| `npm run check:perf` | 通过（22 确定性 + 5 冷启动 + 6 稳态；首跑 `section_chunk_hot` 0.229ms 偶发超 0.22 上限，重跑 0.161ms 通过——本机共享负载噪声，非本改动引入，本改动不触碰运行时路径） |
| `npm run check:full` | 全部 13 项通过（首跑仅 `section_chunk_hot` 稳态噪声判红，复跑 0.191ms 通过；其余项稳定） |

`section_chunk_hot` 的偶发抖动属共享机器噪声：同一二进制、同一基线，单独跑 `check:perf` 时 0.161ms 通过、与全量测试抢 CPU 时偶达 0.23–0.26ms。本改动只改参数 description 字符串，不进入任何热路径，不构成回归；未改基线（改基线属放松，棘轮完整性守卫会拒）。

## 七、审查收口（2026-11-15）

独立会话对抗审查已**放行**：**无 P0/P1**。2 条 P2 均为记档级、非阻断，本轮记档不改：

- **P2-1 PRD 字面量与 CONFIG 的漂移风险**：§二把预算口径以 6000 / 16000 两个具体数字写进 PRD `depth` schema 描述，而代码侧描述串本体是从 `CONFIG` 插值的。日后若调整 `CONFIG` 取值，PRD 里这两处字面量不会自动跟随，存在漂移。属口径同步的维护成本，非本次缺陷；记档待将来调整 `CONFIG` 时一并复核 PRD，本条不改。
- **P2-2 新测试可再收紧**：`tests/smoke/depth-budget-description.test.ts` 现断言描述含 `CONFIG` 插值后的预算数与 `next_content_offset`，已覆盖主路径；可再补对工具/参数描述长度双闸的程序化复核，属可加强项，不影响放行。记档不改。

审查方独立复跑（2026-11-15，Asia/Shanghai，工作区为本改动后状态）：

| 命令 | 结果 |
| :--- | :--- |
| `npm test -- tests/smoke/depth-budget-description.test.ts` | 1 passed |
| `npm test -- tests/smoke/handshake.test.ts` | 25 passed |
| `npm run check:fast` | 8/8 通过 |

审查方另自建巨节独立实测（与 §四口径一致）：`depth=0` 实交 `content` 5948 字节 ≤ 6000（`sectionByteBudget`）、`depth=1` 实交 15924 字节 ≤ 16000（`depthByteBudget`），两次均 `truncated=true` 且带 `next_content_offset`。描述里印的两个预算数与实交上限一致，「超上限即截断并回游标」的语义成立。
