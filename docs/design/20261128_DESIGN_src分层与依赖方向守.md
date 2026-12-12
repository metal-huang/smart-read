# DESIGN：src 分层与依赖方向守卫（分批）

> 日期：2026-11-28 · 状态：**方向已拍板（用户 2026-11-28：全做、分批、dependency-cruiser 后续加），设计待确认**
> 来源：2026-09-24 立项的分层条目，2026-11-28 重测现状后按「先解循环、再加守卫、再拆 router」分批执行。

## 一、现状实测（2026-11-28，HEAD `05c2767`，工作树干净）

- **37 个 .ts / 9523 行**（立项时记 2695 行 / 19 文件，已翻 3.5 倍）。
- 目录分布：根 3563 行 / 12 文件，`search/` 2517 / 10，`pipeline/` 2312 / 10，`cli/` 989 / 4，`session/` 142 / 1。
- 最大文件 **`router.ts` 1843 行**（立项时 555 行，第二名 3.6 倍）。
- 相对 import 边 **114 条，跨目录 60 条**。
- **文件级循环依赖 4 个，全部是 `import type`（纯类型，无运行时环）**：
  1. `accessPolicy → envelope → metrics → types → search/searchIndex → search/wordTokenizer → accessPolicy`
  2. `accessPolicy → envelope → types → search/searchIndex → search/wordTokenizer → accessPolicy`
  3. `pipeline/sectionIndexer → types → search/searchIndex → pipeline/sectionIndexer`
  4. `search/searchIndex → types → search/searchIndex`
- **共同根因**：`types.ts:1` `import type { SearchIndex } from "./search/searchIndex.js"`，只为 `ParsedDoc.search` 一个字段；而 `searchIndex.ts` 又 `import type { IndexedNode, SearchRank } from "../types.js"`。
- 结论：**立项时「今天零违规、首跑不红」的判断已失效**——直接加单向守卫会当场红 4 处。

## 二、批次划分（用户已批准全做、分批）

### 批 1：解开 types ↔ search 类型环（消 3/4 循环）

> **落地记**：[IMPL 批 1 类型下沉](../tech/impl/20261128_IMPL_src分层批1类型下沉.md)（2026-11-28）。
> 实测循环数 **4 → 0**，非本节原写的「4 → 1」；差额原因与「批 2 是否还做」见该 IMPL §2.4，待拍板。

- 把纯数据形状**下沉到 `types.ts`**：`SearchIndex`、`SearchSectionDoc`、`IndexedNode`（若不在 types）、`CodeSpan`（若不在 types）。
- 判据：这些形状是 `ParsedDoc` 的组成部分或纯数据描述，本就属于最底层的类型模块。
- `search/searchIndex.ts` 改为从 `types.ts` import 这些类型（方向变成 `search → types` 单向）。
- 验收：循环数 4 → 1（仅剩 `accessPolicy ↔ wordTokenizer`）。
- **不动任何运行时逻辑**，全是类型搬家；`import type` 擦除后运行时零变化。

### 批 2（原「TagTokenizerChoice 下沉」）—— 已并入批 3

> **状态（2026-11-28 实测，批 1 落地后）**：文件级循环已为 0。原批 2 前提「存在 `accessPolicy ↔ wordTokenizer` 二元环」被证伪——`accessPolicy` 根本不 import `wordTokenizer`，后者只借回边闭合批 1 那两条链。**本批已无环可解，`TagTokenizerChoice` 的搬迁并入批 3 的 `util/text` 下沉，不再单列。**

### 批 3：建 `src/util/text/` 地基层，切断 search ↔ pipeline 双向依赖

> **落地记**：[IMPL 批 3 util-text 地基层](../tech/impl/20261128_IMPL_src分层批3util-text地基.md)（2026-11-28）。
> 实测 search ↔ pipeline 跨目录 import 语句 **9 → 0**，文件级循环 **0 → 0**；纯搬家，编译产物归一化后逐行等价，全量测试与性能守卫全绿。

**为什么必须做**（2026-11-28 实测）：批 1 后循环已 0，但 `search/` 与 `pipeline/` 之间仍有 **9 条真实运行时跨目录边**（非环，是双向互依）：

- `pipeline → search`（8）：`cpLength`、`takeChars`（`search/text.ts`）、`wordStarts`、`WordTokenizer`、`createIcuTokenizer`（`search/wordTokenizer.ts`）、`jaccard`（`search/tokenizer.ts`）、`isWordCandidate`、`WordFilterContext`（`search/outlineTags.ts`）
- `search → pipeline`（2）：`sliceLines`（`pipeline/sectionIndexer.ts`）、`truncateHeading`（`pipeline/outlineRender.ts`）

这些是**跨层共享的纯文本/分词工具**，既不属于 search 也不属于 pipeline，是两者共享的地基。放在两个业务目录里才导致互相 import。

**做法**：建 `src/util/text/`，把这些共享纯工具下沉进去；`search/` 与 `pipeline/` 都只**向下**依赖 `util/text/`，彼此不再互相 import。

- 目录形态：`util` 是「跨层纯工具」这一**层**，`text` 是**域**；将来别的域（`util/math/` 等）有位置，避免 `util/` 变垃圾筐。（用户 2026-11-28 定：`util/text` 两层）
- 下沉清单与来源文件：见上 9+1 条。`TagTokenizerChoice`（现 `accessPolicy.ts`）随 `wordTokenizer` 一并下沉。`jaccard` 是集合相似度，随其唯一消费者 `pipeline/structureScorer.ts` 放入 `util/text/`（注释注明它是通用集合相似度，非文本专属）。
- **纪律**（写进 AGENTS 或本 DESIGN）：`util/text/` 只收「无业务语义、不 import 任何业务层、被两个及以上层使用」的纯函数；带业务判断的不进。
- 搬迁必须逐个核对依赖树：被搬函数若依赖原文件内的私有 helper 或 CONFIG，须一并处理（搬 helper 或改为接收参数），不留悬空引用。
- **运行时行为必须零变化**：搬迁后 `npm test` 全量绿、性能守卫不红；某函数若在性能守卫覆盖路径上，须实测证明耗时未变（红了先证噪声/设计成本，不得擅自调基线）。
- 验收：`search/` 与 `pipeline/` 之间**零运行时跨目录 import**（只允许各自 import `util/text/`、`types`、`config` 等底层）。

### 批 3.5：加 ESLint 依赖方向守卫（零新增依赖）

> **落地记**：[IMPL 批 3.5 依赖方向守卫](../tech/impl/20261128_IMPL_src分层批3.5依赖方向守卫.md)（2026-11-28）。
> 实测首跑全绿（lint 0 error / warning 仍 124、`check:fast` 8/8、`npm test` 68 files 全绿）；四条规则块均注入违规实测会红并点名文件；只改 `eslint.config.mjs`、零新依赖、未动业务源码与性能基线。

- 用 `no-restricted-imports`（门禁 skill `reference-layering.md` 推荐的首选写法，不引新包）。
- 规则（**批 3 落地后才可加**，否则首跑即红）：
  - `src/util/**` **不得 import 任何业务层**（`search/`、`pipeline/`、`cli/`、`router.ts`、`server.ts`）。
  - `src/search/**` 与 `src/pipeline/**` 不得互相 import（只准依赖 `util/`、`types`、`config` 等底层）。
  - `src/cli/**` 可依赖其余，但不得被它们依赖。
  - `src/types.ts` 不得 import 任何 src 内模块（**例外**：`types.ts` 含既有运行时导出 `UNVERIFIED_DOC_VERSION`，措辞须写「纯类型 + 该哨兵常量」，不是字面纯类型模块——2026-11-28 审查 P2-B）。
- 进 `npm run check` 默认档。
- 验收：故意加一条违规 import → lint 当场红；移除 → 绿。

### 批 4：加 dependency-cruiser（用户要求后续加）

> **落地记**：[IMPL 批 4 dependency-cruiser](../tech/impl/20261128_IMPL_src分层批4dependency-cruiser.md)（2026-11-28）。
> 实测首跑绿（`depcruise src` 52 modules / 146 deps、0 violation）；六条规则（`no-circular`、`util-no-business`、`search-pipeline-separation`/反向腿、`business-no-cli`、`types-orphan`）各自注入必红，**三层深 `src/util/a/b/x.ts` 与动态 `await import(...)` 两类缺口实测都被兜住**；进 `check` 与 `full` 两档（检查项 `依赖方向守卫·dependency-cruiser（环/任意深度/动态 import）`，`check:fast` 仍 8/8、`check:full` 由 13 项变 **14 项**——2026-11-28 修：原只进 check、full 漏挂，已补并加「full ⊇ check ⊇ fast」不变量测试）；devDependency 只进 `devDependencies`，knip 无告警。

- 新增 devDependency，须在门禁设计 §6.1 登记表挂号（AGENTS §2.7）。
- 用途：比 ESLint 更强的能力——**检测任意层级的环**（ESLint 只能管我手写的规则，管不了"任何新环"），并补 ESLint 漏报的**三层深目录**与**动态 import** 两类缺口。
- 配置 `.dependency-cruiser.cjs`：`no-circular` 规则 + 分层规则，挂进 `check` 档。
- 验收：故意造一个环 → 红。

### 批 5：拆 `router.ts`（1843 行）

- 按职责拆：**入口导出**与**编排**（版本核对、解析缓存、分页截断与响应组装）分开（2026-12-13 按 5c 实落注记：40KB 迭代回校与响应组装强耦合，故响应组装归 `orchestrate/*.ts`，`router.ts` 瘦为直接重导出入口）。
- 判据来自立项条目：拆完后 `router.ts` 不再直接持有 `parseCache` 或 `CONFIG`（2026-09-24 于 555 行时立，2026-11-28 用户拍板仍按此判据执行，选「完整重写」而非轻量拆分）。
- **风险**：`router.ts` 在性能守卫的 import 图覆盖范围内，拆分可能触发耗时项重测。**不得因此调基线**（须用户拍板）。
- 验收：`npm test` + `check:full` 全绿；性能守卫不因搬家而红（真红则先证是噪声或设计成本）。

**现状实测（2026-11-28，1843 行）与拆法**：三个 handler 本身薄（outline 75 / section 238 / search 190 行），其余约 900 行是互相调用的 helper。按「加载 / 大纲 / 节 / 搜索」四组做依赖分析发现**四组互相依赖**（loader→outline/section、outline→loader/section、section→loader/outline、search→loader/outline），硬按 handler 拆会造出循环依赖、被 dep-cruiser 当场拦红。故分三个子步，每步独立验证：

- **5a 抽纯 helper（先破环）**：把纯树导航（`maxTreeDepth`、`sectionAtLine`、`nextInDocOrder`、`nextAfterSubtree`、`nearestNode`）抽到 `src/pipeline/treeNav.ts`；把纯标题解析/匹配族（`stripMarker`、`headingForms`、`peeledHeadingForms`、`printedTailStartLine`、`nodeForms`、`nodeHeading`、`echoTitle`、`nodeDisplayTitle`、`headingLabel`、`copyableRanges`、`stripPrintedTail`、`matchByHeading`、`headingCandidates`、`disambiguate`、`byOrdinal`、`byLineAsc`、`printedTitleAgrees`、`matchPeeled`、`resolveByHeading`、`resolveByLine`、`mismatchedCoordinate`、`coordinateDriftNotice`）抽到 `src/pipeline/headingMatch.ts`。纯机械搬运、零逻辑改动；这两个模块只依赖 `types`/`config`/`util/text`，不依赖 router。
- **5b 抽加载编排**：`decodeLoadedBytes`、`buildParsedDoc`、`resolveInputPath`、`openTarget`、`loadDocByPath`、`truncateFrontmatterRaw`、`frontmatterField`、`pushFrontmatterHint`、失败包装族（`businessFailure`、`withNotice`、`readFailureReason`、`unresolvedFailure`、`readFailure`、`finalizeEnvelope`）抽到 `src/orchestrate/docLoad.ts`。**这一步让 `parseCache` 离开 `router.ts`。**
- **5c 抽三工具编排 + router 瘦成入口重导出**：`handleOutline`/`handleSection`/`handleSearch` 的处理逻辑与响应组装分别抽到 `src/orchestrate/outline.ts`、`section.ts`、`search.ts`；`router.ts` 仅直接重导出三个 handler，不再直接 import `CONFIG`/`parseCache`。
- **每子步验收**：`npx depcruise src` 0 violation、`check:fast` 8/8、`npm test` 全量绿、`check:full` 全绿；5a/5b 额外要求编译产物归一化后 0 行差异（证明纯搬家）；5c 要求 `git grep -n "CONFIG\|parseCache" src/router.ts` 为空。
- **落地记（5a）**：[IMPL 批 5a 纯 helper 抽取](../tech/impl/20261128_IMPL_src分层批5a纯helper抽取.md)（2026-11-28）。实测纯搬家成立：27 个函数 token 级逐字一致、两个 bundle 按模块归一化后 0 行差、`depcruise src` 0 violation、`router.ts` 1843 → 1426 行；`check:full` 13/14，唯一红项为既有 `section_chunk_hot` 环境噪声（A/B 双侧都红，性能基线未动）；5b/5c 未做。
- **落地记（5b）**：[IMPL 批 5b 加载编排抽取](../tech/impl/20261129_IMPL_src分层批5b加载编排抽取.md)（2026-11-29）。加载/失败包装与 `parseCache` 直接持有已移出 router，`displayPath` 已下沉 `util/path`；**5c 状态见下条**。
- **落地记（5c）**：[IMPL 批 5c 三工具编排抽取](../tech/impl/20261203_IMPL_src分层批5c三工具编排抽取.md)（2026-12-03；2026-12-13 独立对抗审查收口）。三个 handler 及专属 helper 已分别移入 `orchestrate/outline.ts`、`section.ts`、`search.ts`，router 改为同签名直接重导出，不再直接引用 `CONFIG`/`parseCache`；P1 守卫缺口紧随合并入 `.dependency-cruiser.cjs`。

**已知代价**：`orchestrate/` 是新目录名（不套 `services/`/`store/` 范式，因为它装的是「本工具集的编排」，不是业务服务/数据访问）。命名待实现时按 AGENTS 文档体系确认，若用户有更好命名可改。

## 三、不做

- 不引入 `services/`/`store/` 这类新层——本仓是单进程 MCP server，没有 DB/HTTP 边界，硬套三层范式是教条。
- 不改任何 response body 契约。
- 不为分层引入运行时代价或新运行时依赖。
- 不动 `src` 以外目录。

## 四、验收（整体）

1. 文件级循环依赖 **0**。
2. ESLint 依赖方向规则进 `check` 默认档，违规当场红。
3. `dependency-cruiser` 的 `no-circular` 进 `check` 档。
4. `router.ts` 拆分后不再持有 `parseCache`/`CONFIG`，且 `check:full` 全绿、性能守卫不红。
5. 每批独立 commit + 独立跨模型审查；性能基线任何松动须用户拍板。

## 五、顺序与依赖

批 1（已完成）→ 批 3（建 `util/text/` 切断 search↔pipeline）→ 批 3.5（ESLint 守卫，此时应首跑全绿）→ 批 4（dep-cruiser）→ 批 5（拆 router，最后做，风险最高）。

**批 3.5 守卫必须在批 3 之后**，否则首跑就红（search↔pipeline 那 9 条运行时边会被拦），会被当成"守卫坏了"。
