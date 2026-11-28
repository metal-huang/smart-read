# IMPL：src 分层批 5a —— 抽 `router.ts` 纯 helper 到 `pipeline/`

> 日期：2026-11-28 · 方案：[DESIGN src 分层与依赖方向守](../../design/20261128_DESIGN_src分层与依赖方向守.md)（用户 2026-11-28 拍板完整重写，分 5a/5b/5c）
> 测量工作区：`<repo>`，基线 `6a89eeb`（批 5 设计 docs commit），改动未提交时实测。
> 批次：**批 5a / 5a+5b+5c**（本批只做 5a 纯 helper 抽取；5b/5c 未做）。

## 一、交付范围

### 1.1 搬运清单（纯机械搬运，函数体逐字不变）

**新建 `src/pipeline/treeNav.ts`（91 行）**：纯树导航 5 个函数。

| 函数 | 原 router.ts 行 |
| :--- | :--- |
| `maxTreeDepth` | 87-98 |
| `sectionAtLine` | 822-836 |
| `nextInDocOrder` | 838-859 |
| `nextAfterSubtree` | 861-887 |
| `nearestNode` | 989-994 |

**新建 `src/pipeline/headingMatch.ts`（347 行）**：纯标题解析/匹配 22 个函数 + 它们依赖的 2 个常量。

| 函数 / 常量 | 原 router.ts 行 |
| :--- | :--- |
| `SPACE_CHARS`（常量） | 890 |
| `stripMarker` | 893-899 |
| `headingForms` | 907-912 |
| `peeledHeadingForms` | 928-944 |
| `printedTailStartLine` | 951-964 |
| `nodeForms` | 967-972 |
| `nodeHeading` | 974 |
| `echoTitle` | 982 |
| `nodeDisplayTitle` | 984-985 |
| `headingLabel` | 987 |
| `copyableRanges` | 1000-1005 |
| `PRINTED_NOTE_INNER`（常量） | 1013 |
| `stripPrintedTail` | 1022-1042 |
| `matchByHeading` | 1045-1059 |
| `headingCandidates` | 1062-1070 |
| `disambiguate` | 1073-1079 |
| `byOrdinal` | 1086-1088 |
| `byLineAsc` | 1090 |
| `printedTitleAgrees` | 1099-1104 |
| `matchPeeled` | 1119-1144 |
| `resolveByHeading` | 1150-1193 |
| `resolveByLine` | 1196-1207 |
| `mismatchedCoordinate` | 1217-1222 |
| `coordinateDriftNotice` | 1224-1231 |

说明：`nearestNode` 原位置夹在标题匹配族中间，按职能归 `treeNav`；`headingMatch` 从 `./treeNav.js` import 它和 `sectionAtLine`，方向单一（treeNav 不反向 import headingMatch），无环。

### 1.2 两个新模块的依赖面（实测）

`src/pipeline/treeNav.ts` 只有一条 import：

```ts
import type { IndexedNode } from "../types.js";
```

`src/pipeline/headingMatch.ts` 的 import 面：

```ts
import { CONFIG } from "../config.js";
import { displayPath } from "../envelope.js";
import { truncateHeading } from "../util/text/truncateHeading.js";
import { ordinalSuffix, stripPrintedOrdinal, stripTruncMark } from "./outlineRender.js";
import { nearestNode, sectionAtLine } from "./treeNav.js";
import type { IndexedNode, ParsedDoc, SectionArgs } from "../types.js";
```

- 不 import `router.ts`、`search/*`、任何带状态的 `pipeline/*` 模块。
- `outlineRender.ts` 是**同目录纯 helper**（只依赖 `config` / `util/text` / `types`），用它的印刷端剥除三件套 `ordinalSuffix` / `stripPrintedOrdinal` / `stripTruncMark`，避免把同一格式的印刷与剥除定义复制成两份。
- **依赖面与任务书的一处偏差（只报不修）**：`resolveByHeading` / `resolveByLine` 的 miss 文案要用 `displayPath`（Windows 反斜杠安全化），它现在住在 `envelope.ts`。`envelope.ts` 的 `displayPath` 是纯函数，且 `pipeline/formatDetector.ts` 在改动前就 import 同一个函数，属既有先例、无环。若严格执行「只依赖 `types`/`config`/`util/text`」，需要后续把 `displayPath` 下沉到 `util/`；本批未动其他文件，无法顺手完成。

### 1.3 原文件处置

`src/router.ts` 删除全部原定义，不留重复定义、不留 re-export 转发；改为 import：
- 从 `./pipeline/treeNav.js`：`maxTreeDepth`、`nextAfterSubtree`、`nextInDocOrder`（`sectionAtLine` / `nearestNode` 只被 headingMatch 内部用，router 不 import）。
- 从 `./pipeline/headingMatch.js`：`coordinateDriftNotice`、`echoTitle`、`mismatchedCoordinate`、`nodeHeading`、`resolveByHeading`、`resolveByLine`。

同时移除 router 里因此失效的 import：`truncateHeading`，以及 `outlineRender` 的 `ordinalSuffix` / `stripPrintedOrdinal` / `stripTruncMark`。`type Located` 不在搬运清单，保留在 router（`locateSection` 使用）。

## 二、函数体逐字不变证据

用脚本从 `git show HEAD:src/router.ts` 按声明起点 + 花括号配对切出每个函数原文，与两个新模块中的同名声明对比（新模块仅多一个 `export ` 关键字）：

```
TOKEN-LEVEL EXACT: 29/29（27 函数 + 2 常量）
```

- 27 个函数 + 2 个常量，全部在去掉 `export ` 后 token 级（忽略空白）逐字一致（2026-11-28 审查独立复现 29/29）。
- **最终 commit 中 29/29 去掉 `export ` 后字节级也完全一致**（审查独立复现）。成文过程中曾记「26/27 字节级」是中间态：当时 `byLineAsc` 曾加 `export` 导致超 prettier 120 列折行；最终收窄导出后 `byLineAsc` 未导出、保持单行，该差异已消失。
- 常量 `SPACE_CHARS`、`PRINTED_NOTE_INNER` 同样按原文本搬入。

## 三、编译产物归一化后 0 行差异（最有力）

### 3.1 方法

1. 改动前在工作区跑 `npm run build`，把 `dist/index.js`、`dist/cli.js` 存到工作区外作基线。
2. 改动后再 `npm run build`。
3. 归一化脚本：按 esbuild 的 `// src/<path>.ts` banner 把 bundle 切成**每源文件一个 chunk**（模块顺序差异因此被消除）；每个 chunk 内去掉空行、行尾空白，并把自别名 `X as X` 还原成 `X`；然后逐 chunk 比较行多重集。
4. 对 router 这个必然变化的 chunk，额外验证「基线 router chunk 的行集合 == 新 router + treeNav + headingMatch 三个 chunk 的并集」。

### 3.2 真实输出

```
=== dist/index.js ===
modules baseline=40 new=42
identical modules (39): __preamble__, src/accessPolicy.ts, src/config.ts, src/envelope.ts, src/index.ts, src/metrics.ts, src/pathIdentity.ts, src/pipeline/encodingDetector.ts, src/pipeline/formatDetector.ts, src/pipeline/outlineRender.ts, src/pipeline/paragraphMap.ts, src/pipeline/sectionIndexer.ts, src/pipeline/sectionReader.ts, src/pipeline/structureParser.ts, src/pipeline/structureScorer.ts, src/pipeline/textDecoder.ts, src/roots.ts, src/runtime.ts, src/search/bm25.ts, src/search/hitFormat.ts, src/search/hitSnap.ts, src/search/hitWindow.ts, src/search/outlineTags.ts, src/search/querySyntax.ts, src/search/searchIndex.ts, src/search/text.ts, src/search/tokenizer.ts, src/search/wordTokenizer.ts, src/server.ts, src/session/parseCache.ts, src/telemetry.ts, src/types.ts, src/util/text/codePoints.ts, src/util/text/jaccard.ts, src/util/text/sliceLines.ts, src/util/text/tokenizer.ts, src/util/text/truncateHeading.ts, src/util/text/wordFilter.ts, src/util/text/wordTokenizer.ts
differing modules (3):
src/pipeline/headingMatch.ts: baseline=0 new=182
src/pipeline/treeNav.ts: baseline=0 new=65
src/router.ts: baseline=1187 new=940
router+new modules union: baseline=1187 new=1187
union residual diff lines: 0
```

```
=== dist/cli.js ===
modules baseline=42 new=44
identical modules (41): __preamble__, src/accessPolicy.ts, src/cli/args.ts, src/cli/index.ts, src/cli/main.ts, src/cli/render.ts, src/config.ts, src/envelope.ts, src/metrics.ts, src/pathIdentity.ts, src/pipeline/encodingDetector.ts, src/pipeline/formatDetector.ts, src/pipeline/outlineRender.ts, src/pipeline/paragraphMap.ts, src/pipeline/sectionIndexer.ts, src/pipeline/sectionReader.ts, src/pipeline/structureParser.ts, src/pipeline/structureScorer.ts, src/pipeline/textDecoder.ts, src/roots.ts, src/runtime.ts, src/search/bm25.ts, src/search/hitFormat.ts, src/search/hitSnap.ts, src/search/hitWindow.ts, src/search/outlineTags.ts, src/search/querySyntax.ts, src/search/searchIndex.ts, src/search/text.ts, src/search/tokenizer.ts, src/search/wordTokenizer.ts, src/session/parseCache.ts, src/telemetry.ts, src/types.ts, src/util/text/codePoints.ts, src/util/text/jaccard.ts, src/util/text/sliceLines.ts, src/util/text/tokenizer.ts, src/util/text/truncateHeading.ts, src/util/text/wordFilter.ts, src/util/text/wordTokenizer.ts
differing modules (3):
src/pipeline/headingMatch.ts: baseline=0 new=182
src/pipeline/treeNav.ts: baseline=0 new=65
src/router.ts: baseline=1187 new=940
router+new modules union: baseline=1187 new=1187
union residual diff lines: 0
```

即：**两个 bundle 的全部有效代码行，只有 router chunk 按设计被拆成三个 chunk，其余 chunk 逐行等价，总残差 0 行**。原始字节数 `index.js 1,088,803 → 1,088,864`、`cli.js 613,821 → 613,882`（各 +61 B），差异全部来自新增的两个 `// src/...` banner 与模块边界，无代码增删。

另做全局排序行对比（去掉 banner/空行、自别名还原后按行排序）：`baseline lines=31813 new lines=31813`，残差 0 行。

## 四、检查结果（2026-11-28，本工作区）

| 命令 | 结果 |
| :--- | :--- |
| `npm run build` | ✓ 通过 |
| `npx depcruise src` | ✓ **0 violation**（54 modules / 154 dependencies cruised） |
| `npm run check:fast` | ✓ 8/8 全部通过 |
| `npm run typecheck` | ✓ 通过，0 error |
| `npm test` | ✓ 68 files / 1055 passed / 8 skipped |
| `npx knip` | ✓ 通过（修正前有 16 个「仅模块内使用却被导出」，已收窄为只导出跨模块使用的 6 个） |
| `npx eslint`（三个改动源文件） | ✓ 0 error（warn 124 与基线一致） |
| `npm run check:full` | **13/14 项通过**；唯一红项：性能守卫 `section_chunk_hot`（见下） |

### 4.1 `section_chunk_hot` 性能红项：A/B 证明是既有环境噪声

`bench/measure-hot.ts` 的 `section_chunk_hot` 在**原封不动的 HEAD 版 router**（`git show HEAD:src/router.ts` 临时还原）与新实现上各跑 3 次，交替采样（同一台机器、同一时段）：

```
基线（HEAD router）: 0.2838 / 0.2758 / 0.2593 ms（rme 9.77 / 8.49 / 4.68%）
新实现              : 0.2908 / 0.2651 / 0.2952 ms（rme 7.72 / 9.14 / 3.57%）
守卫上限：0.22 ms
```

两侧分布重叠且**基线自己就红**，与 [批 3 IMPL §八](20261128_IMPL_src分层批3util-text地基.md) 已登记的 `section_chunk_hot` 间歇假红一致；本次**未改 `bench/`、未动任何性能基线**。`check:full` 其余 13 项（含构建、knip、依赖方向、类型检查、lint、全量测试）全绿。

## 五、`src/router.ts` 行数

| | 行数 |
| :--- | ---: |
| 改动前 | 1843 |
| 改动后 | **1426** |

净减 417 行（`git diff --numstat`：+9 / -426）。新增 `treeNav.ts` 91 行、`headingMatch.ts` 347 行（含模块头说明与 import，函数文本逐字搬自 router）。

## 六、未验项

1. **5b / 5c 未做**：本批只做 5a 的纯 helper 抽取；`router.ts` 仍持有 `parseCache` 与 `CONFIG`。
2. **`section_chunk_hot` 未能取得全绿**：只做到 A/B 证明是环境噪声（上节）；共享机器当前负载下基线自身超上限。
3. **未跑跨模型独立审查**：AGENTS §3 的 CR 步须由实现者之外的独立会话执行，本次未做。
4. **未把 `displayPath` 下沉到 `util/`**：见 §1.2，属任务书依赖面与实际依赖的一处偏差，留待后续批次（需用户批准才动 `envelope.ts`）。

## 七、分组观察（只报不修）

- `headingMatch.ts` 实际多依赖 `envelope.ts` 的纯函数 `displayPath`（详见 §1.2）——任务书「只依赖 types/config/util-text」在此项上不可字面满足；不改逻辑无法规避，建议后续把 `displayPath` 下沉 `util/`。
- `nearestNode` 原在 router 中夹在标题匹配函数之间，但语义属树导航，已归 `treeNav.ts`；`headingMatch.ts` 单向 import `treeNav.ts`，无环。
- 未发现任何被搬函数依赖 router 里的有状态函数 / 闭包；无「分组错误」需要停下的一类问题。

## 九、审查收口（2026-11-28）

**跨模型独立审查（GLM）放行：P0=0，P1=0，2 条 P2 不阻塞。**

- **函数体逐 token 对比**：审查用真 TypeScript scanner（规避花括号陷阱）核对 27 函数 + 2 常量，**token 级 29/29 一致、去 `export` 后字节级 29/29 全等**（比本文成文时的 27/27 中间态更强）；router 删除的顶层声明恰为 29 项清单，无漏搬、无残留重复、保留声明零改动。
- **造环**：depcruise 0 violation（54 modules/154 deps）+ 自写 Tarjan SCC 0 环双方法互证；treeNav→types 仅 1 条；headingMatch 依赖 config/envelope/util-text/outlineRender/treeNav/types（与 LEAD 交底一致，`displayPath` 待后续下沉 util）。
- **编译产物**：审查自定归一化法（按 banner 切 chunk、逐行有序对比，比实现方的行多重集更严）：index.js 39→41 chunk、38 个共有 chunk 逐行全等，router chunk 1187 = 新 router+treeNav+headingMatch 并集 1187，**残差 0**；cli.js 同。
- **行为等价**：真实 stdio MCP 20 次工具调用（同名节序号整行抄回、第四级剥尾注、真标题撞尾注格式、超长标题截断抄回、breadcrumb、文头零散行、search 命中行下钻、unverified 哨兵、CAS 戳不符、查无、outline 续读），**两树 transcript SHA256 完全相同**。
- **性能红项**：审查交替采样 4 轮×2 树，base 自己也会红（0.28 vs 上限 0.22），且在安静窗口 `check:full` **14/14 全绿**——确认既有环境噪声，非本批回归，基线零改动。
- **P2 处置**：① `displayPath`/`outlineRender` 依赖面偏差——实现方已登记未验项，批 5b 下沉 `displayPath` 到 util；② 本文「26/27 字节级」为中间态旧说法，已在 §二 订正为最终 29/29。
