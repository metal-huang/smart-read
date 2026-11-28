# IMPL：src 分层批 3 —— 建 `src/util/text/` 地基层，切断 search ↔ pipeline 双向依赖

> 日期：2026-11-28 · 方案：[DESIGN src 分层与依赖方向守](../../design/20261128_DESIGN_src分层与依赖方向守.md)（用户 2026-11-28 批准全做、分五批；批 2 已并入本批）
> 测量工作区：`<repo>`，基线 `6f6bf16`（DESIGN 落档 commit），改动**未提交**时实测。
> 批次：**批 3 / 5**（建 `util/text` 地基层、切断 search ↔ pipeline）。批 3.5 加 ESLint 守卫，批 4 加 dependency-cruiser，批 5 拆 router。

## 一、交付范围

批 1 之后文件级循环已为 0，但 `search/` 与 `pipeline/` 之间仍有真实运行时跨目录 import（双向互依，
非环）。本批把这些**跨层共享纯工具**下沉到新的 `src/util/text/`，让两个业务目录都只向下依赖它，
彼此不再互相 import。**纯搬家，零逻辑改动。**

### 1.1 下沉清单（来源文件 → 新文件）

| 符号 | 来源文件 | 新文件 | 说明 / 附带搬动的 helper |
| :--- | :--- | :--- | :--- |
| `takeChars`、`cpLength` | `src/search/text.ts` | `src/util/text/codePoints.ts` | 码位级截取/计数；无依赖 |
| `CJK_RUN`、`TOKEN_RE` | `src/search/tokenizer.ts` | `src/util/text/tokenizer.ts` | 正则底座纯常量。**被 `createIcuTokenizer`/`wordStarts` 依赖，必须随之下沉**，否则 util 会反向 import search |
| `WordTokenizer`(类型)、`createIcuTokenizer`、`wordStarts` | `src/search/wordTokenizer.ts` | `src/util/text/wordTokenizer.ts` | 附带搬动其私有 helper `makeWords`、`segmentCjkIcu`、`segmenter` |
| `TagTokenizerChoice`(类型) | `src/accessPolicy.ts` | `src/util/text/wordTokenizer.ts` | 原批 2，随 wordTokenizer 一并下沉 |
| `jaccard` | `src/search/tokenizer.ts` | `src/util/text/jaccard.ts` | 通用集合相似度，非文本专属（注释已注明） |
| `isWordCandidate`、`WordFilterContext`(类型) | `src/search/outlineTags.ts` | `src/util/text/wordFilter.ts` | 附带搬动其 helper `failsShapeFilter`、`failsLexicalFilter`、`failsDfFilter` 与常量 `STOPWORDS`、`CJK_FUNCTION_WORDS`、`STOP_DF_RATIO`（否则悬空引用 / 反向 import） |
| `sliceLines` | `src/pipeline/sectionIndexer.ts` | `src/util/text/sliceLines.ts` | 行区间切片；无依赖 |
| `truncateHeading` | `src/pipeline/outlineRender.ts` | `src/util/text/truncateHeading.ts` | 附带搬动其 helper `truncMark`（`LINE_TRUNC_MARK` 仍从新位置取 `truncMark` 计算） |

### 1.2 原文件处置（只搬跨层共享那部分，其余保留）

| 原文件 | 保留内容 | 搬走内容 |
| :--- | :--- | :--- |
| `src/search/text.ts` | `CpText`、`buildCpText` 及其二分 helper（**仅 search 内部使用**） | `takeChars`、`cpLength` |
| `src/search/tokenizer.ts` | `tokenize`/`tokenizeForIndex`/`tokenizePreservingCase`/`cjkTokens` | `CJK_RUN`、`TOKEN_RE`、`jaccard` |
| `src/search/wordTokenizer.ts` | jieba 探针与策略解析：`JiebaProbe`、`createJiebaTokenizer`、`buildJiebaProbe`、`loadJieba`、`resolveTagTokenizer`（依赖运行时 import 探测，非纯函数，留在 search） | `WordTokenizer`、`createIcuTokenizer`、`wordStarts`、`makeWords` |
| `src/search/outlineTags.ts` | `TagOptions`、`CodeRegions`、`sectionTags`、`buildAllTags`、`isCodeWord`、`codeWordCounts`、`sectionCodeRegions`、`wordPositions` 等标签渲染与代码词判定 | `isWordCandidate`、`WordFilterContext` 及全部过滤 helper/常量 |
| `src/pipeline/sectionIndexer.ts` | `buildLineStarts`、`slugify`、`indexSections`、`indexAsChunks` 等 | `sliceLines` |
| `src/pipeline/outlineRender.ts` | 渲染/翻页、`LINE_TRUNC_MARK`、`stripTruncMark` 等 | `truncateHeading`、`truncMark` |

**不留 re-export 转发**：所有 import（含测试、`tools/`）直接改到新路径。无一处保留 `export { x } from "./old"` 转发。

**判定「整个文件搬 vs 只搬部分」**：本批涉及的原文件都有别的 export（如上表），故全部只搬跨层共享那部分，原文件保留。

### 1.3 改动文件

生产代码：新增 `src/util/text/` 7 个文件；修改 `src/search/{text,tokenizer,wordTokenizer,outlineTags,searchIndex,bm25,hitFormat}.ts`、
`src/pipeline/{sectionIndexer,outlineRender,paragraphMap,sectionReader,structureScorer}.ts`、`src/router.ts`、`src/runtime.ts`、`src/accessPolicy.ts`。

测试 / 工具：`tests/integration/{dual-gate-budget,paragraph-map}.test.ts`、`tests/unit/{degradedChunks,hitFormat,outlineRender,outlineTags,sectionReader,wordTokenizer}.test.ts`、`tools/hitWindowProbe.ts`
（均为 import 路径改指向，无断言改动）。

**未动**：任何函数体逻辑、任何常量取值、任何 response body 契约、`config.ts`、`bench/`、`gate/`、`docs/prd/`。

## 二、跨目录边前后（实测）

临时脚本 `tests/.tmp/depscan.mjs`（`tests/.tmp/` 被 `.gitignore` 排除，跑完已删，不入仓）。用 TypeScript
compiler API 枚举每个源文件的**静态相对 import/export**（含 `import type`，另计动态 `import()`），
按目录归类后统计 `search/` 与 `pipeline/` 之间的边。

### 2.1 改动前（基线 `6f6bf16` 工作区）

`search/` ↔ `pipeline/` 跨目录 import **语句 9 条**，全部为运行时（无 `import type`）：

```
pipeline → search（5 条语句 / 8 个符号，其中 WordTokenizer、WordFilterContext 为类型符号）
  pipeline/paragraphMap.ts    → search/outlineTags.ts     (isWordCandidate, WordFilterContext)
  pipeline/paragraphMap.ts    → search/wordTokenizer.ts   (wordStarts, WordTokenizer)
  pipeline/paragraphMap.ts    → search/text.ts            (cpLength, takeChars)
  pipeline/structureScorer.ts → search/tokenizer.ts       (jaccard)
  pipeline/structureScorer.ts → search/wordTokenizer.ts   (createIcuTokenizer)
search → pipeline（4 条语句 / 2 个符号）
  search/hitFormat.ts    → pipeline/sectionIndexer.ts     (sliceLines)
  search/hitFormat.ts    → pipeline/outlineRender.ts      (truncateHeading)
  search/outlineTags.ts  → pipeline/sectionIndexer.ts     (sliceLines)
  search/searchIndex.ts  → pipeline/sectionIndexer.ts     (sliceLines)
```

按 import 语句粒度是 **9 条**（任务书说「9 条」即此口径）；按符号粒度是 **10 个**（8 + 2），其中
`WordTokenizer`、`WordFilterContext` 是类型符号，故**运行时符号边 8 个**。任务书「7~8」指运行时的量级，实测 8。

### 2.2 改动后（本工作区）

```
search/ 与 pipeline/ 之间跨目录 import：语句 0 条，运行时 0 条
```

```
文件级循环（SCC size > 1）：0
```

### 2.3 src 规模变化

| | 文件数（不含 `chardet.d.ts`） | 总行数 |
| :--- | ---: | ---: |
| 改动前 | 36 | 9482 |
| 改动后 | 43 | 9550 |

净增 7 个文件、68 行（约 0.7%）。增量来自 7 个新文件的头部说明注释与 `sliceLines` 的 doc 注释，
函数体是逐字搬家、不是重写。

### 2.4 util/text 纪律（实测）

`util/text/` 内 7 个文件：`codePoints` / `jaccard` / `sliceLines` / `tokenizer` / `truncateHeading` /
`wordFilter` / `wordTokenizer`。其中 5 个零相对 import；`wordTokenizer.ts` 只 import 同目录
`./tokenizer.js`；`truncateHeading.ts` 只 import `../../config.js`（`CONFIG` 常量叶子模块）。

**没有任何一个 `util/text/` 文件 import `search/`、`pipeline/`、`cli/`、`router.ts`、`server.ts`。**

## 三、运行时零变化的依据

纯搬家，函数体逐字未改。给两条可核对证据：

### 3.1 编译产物归一化后逐行等价（最有力）

`npm run build` 走 esbuild 打两个 bundle（`dist/index.js`、`dist/cli.js`）。对改动前后各构建一次，逐字节对比：

- 原始字节数略有差异（index.js `1,088,576 → 1,088,803`，cli.js `613,594 → 613,821`），差异**全部来自**：
  1. 新文件带来 esbuild 的 `// src/util/text/*.ts` 模块 banner 注释；
  2. 模块拼接顺序改变，使 esbuild 给同名局部绑定自动加数字后缀（`join` / `join2` / `join3` 等）；
  3. `X as X` 自别名形态（与 `X` 语义相同）与模块间空行。
- 把上述三类纯装饰差异归一化（剥 `// src/` banner、剥别名数字后缀、剥 `X as X`、忽略空行）后，
  **两个 bundle 均 0 行差异**：

```
=== index.js normalized(code-only) diff lines: 0 ===
=== cli.js    normalized(code-only) diff lines: 0 ===
TOTAL residual diff lines: 0
```

即：编译产物的**全部有效代码语句**在改动前后逐行等价，只有 esbuild 内部命名/注释装饰随模块边界变化。

### 3.2 全量测试

`npm test` 68 文件 / 1053 passed / 8 skipped，全绿（见 §四）。这是行为不变的最强佐证：测试覆盖
search 检索、tags、命中格式化、段落词频线索、目录渲染与翻页、CLI 与 MCP 往返，任何运行时偏移都会被抓住。

## 四、检查结果（2026-11-28，改动未提交，本工作区）

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | ✓ 通过，0 error |
| `npm run check:fast` | ✓ 全部 8 项通过（定向格式检查因暂存区当时为空未触发；随后对全部改动文件单独跑 `prettier --check` 全通过） |
| `npm test` | ✓ 68 files / 1053 passed / 8 skipped |
| `npm run check:full` | ✓ 全部 13 项通过，含构建、knip、完整性能守卫 |
| 性能守卫（`check:full` 内独占串行项） | ✓ 22 项确定性断言 + 5 项冷启动带宽 + 6 项稳态带宽全过；**基线零改动** |
| `npx prettier --check`（全部改动文件） | ✓ All matched files use Prettier code style |

`search/searchIndex.ts`、`pipeline/*` 在度量台 import 图的传递闭包内，`check:full` 触发性能守卫；
**没有触碰 `bench/` 任何文件，没有调整任何阈值**，性能守卫照常通过。

## 五、`util/text/` 的纪律（本批钉下，批 3.5 用守卫固化）

1. **只收无业务语义的纯函数/常量**：带业务判断的（如 tags 渲染、检索打分、目录翻页）不进。
2. **不 import 任何业务层**：不得 `import` `search/`、`pipeline/`、`cli/`、`router.ts`、`server.ts`。
   仅可依赖同目录兄弟模块与底部叶子（如 `config.ts` 的事件常量）。
3. **被 ≥ 两层使用才进**：只服务单层的工具留在各自业务目录（如 `CpText`/`buildCpText` 只在 search 用，故留 `search/text.ts`）。
4. **两层目录结构**：`util` 是「跨层纯工具」这一层，`text` 是域；将来别的域（如 `util/math/`）另有位置，避免 `util/` 变垃圾筐。
5. **纯搬家不改逻辑**：搬动只允许改 import 路径与注释落位；发现被搬函数有 bug 只报告不修（本批未发现 bug）。

## 六、未验项

1. **未跑跨模型独立审查**：AGENTS §3 的 CR 步须由实现者之外的独立会话执行，本次未做。
2. **未验证 dependency-cruiser（批 4）视角下的环与分层**：本次用自写脚本（TS compiler API + Tarjan SCC）单判据，未引第三方交叉验证；批 4 落地会用其 `no-circular` 与分层规则复核。
3. **批 3.5 的 ESLint 依赖方向守卫尚未加**：本批只清边，守卫在下一批落地；届时 `src/util/** 不得 import 业务层`、`search/` 与 `pipeline/` 不得互相 import 应首跑即绿（本批已把边清零）。
4. **DESIGN §二 批 3「9 条运行时边」口径**：按 import 语句实测为 9 条、按符号为 10 个（8 运行时 + 2 类型），与 DESIGN 的列表逐项对上，唯「9」是语句/符号混述，已在 §2.1 澄清，DESIGN 原文未改（改口径属方案变更，由用户确认后再回写）。

## 七、附带观察（只报不修）

- `search/text.ts` 的 `takeChars`（`codePointAt` 单遍实现）与 `pipeline/outlineRender.ts` 中一个**同名本地**
  `takeChars`（`Array.from` 实现）语义等价但各自独立存在，属**改动前既有**的重复实现。本批把前者下沉到
  `util/text/codePoints.ts`；后者的本地实现保持不动（仅服务 `firstLineRow`，不是跨层共享）。非 bug，记录备查。
- 本批未发现被搬函数存在逻辑缺陷。

## 八、审查收口（2026-11-28）

**跨模型独立审查（GLM）放行：P0=0，P1=0，3 条 P2 观察不阻塞。**

- **跨目录边独立复现**：自写扫描脚本（静态 import/export-from + 动态 import，Tarjan SCC）对 23b351f 全量扫描——`search↔pipeline` 跨目录 import **0 条**、文件级循环 **0**、re-export 转发 **0**；`util/text` 7 文件中 5 个零相对 import，`truncateHeading` 仅 import `config.ts`（叶子），`wordTokenizer` 仅 import 同目录 `./tokenizer.js`，**无任何业务层 import**。
- **搬迁等价性逐函数核对**（基线 6f6bf16 vs 23b351f 逐字对比）：全部逐字一致、零逻辑改动。含带 helper 的 wordFilter（STOPWORDS 60 词 / CJK_FUNCTION_WORDS 45 词 / STOP_DF_RATIO=0.5 / fails* 三 helper）、wordTokenizer（makeWords/segmentCjkIcu + 模块级 `let segmenter`）、truncateHeading（truncMark）、tokenizer（CJK_RUN/TOKEN_RE）。唯一可见差异：`makeWords` 从私有改导出（为 jieba 侧复用，无行为影响）。
- **原文件保留部分完好**：text.ts 留 CpText/buildCpText、wordTokenizer.ts 留 jieba 探测族、outlineTags.ts 留 tags 渲染、tokenizer.ts 留 tokenize 族、sectionIndexer/outlineRender 留索引/渲染，均编译通过、测试覆盖、行为未变。
- **真实 MCP 新旧对照**：两侧各跑 stdio 探针（listTools + 4 份 outline + heading/line 两种 section 定位 + 中/英/无命中 3 组 search），响应逐字节 diff——差异**全部**可归因于 worktree 目录名差 2 字符（payload_bytes +2）与 doc_version（mtime 不同）；其余逐字节一致，tags/命中行/标题截断/行切片全部正常。
- **性能守卫**：`section_chunk_hot` 间歇假红，审查用双侧交替采样（3 轮中位、每轮独立子进程）证明两侧分布重叠（0.20~0.30ms，基线自己也红），属既有在案的环境噪声（IMPL 20261007 已登记）；本 commit 未触碰 bench/gate，**性能基线零改动**。

**P2 观察（不阻塞，记录备查）**：① `makeWords` 私有改导出使 util/text 面变宽，批 3.5 加守卫时可确认无需收窄；② `section_chunk_hot` 探针 0.22ms 上限余量近零，后续遇红先按双侧交替采样排除噪声；③ `takeChars` 双实现并存为改动前既有重复，非本批引入。
