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

### 批 2：解开 accessPolicy ↔ wordTokenizer 类型环

> **状态（2026-11-28 实测）**：批 1 落地后文件级循环已为 0，`accessPolicy ↔ wordTokenizer` 本就不是二元环
> （`accessPolicy` 不 import `wordTokenizer`，后者只借回边 `wordTokenizer → accessPolicy` 闭合批 1 的那两条链）。
> 本批已无环可解，是否仍做见 [IMPL 批 1](../tech/impl/20261128_IMPL_src分层批1类型下沉.md) §2.4 与 §五-1。

- `TagTokenizerChoice`（`accessPolicy.ts:47`）下沉到 `types.ts`；`wordTokenizer.ts` 改从 types 拿。
- 验收：**文件级循环 0 个**。

### 批 3：加 ESLint 依赖方向守卫（零新增依赖）

- 用 `no-restricted-imports`（门禁 skill `reference-layering.md` 推荐的首选写法，不引新包）。
- 规则：
  - `src/types.ts` **不得 import 任何 src 内模块**（纯类型最底层）。
  - `src/search/**` 不得 import `src/pipeline/**` 或 `src/cli/**`。
  - `src/pipeline/**` 不得 import `src/cli/**`。
  - `src/cli/**` 可依赖其余，但不得被它们依赖。
- 进 `npm run check` 默认档（ESLint 已在档内，规则生效即被 lint 棘轮计数）。
- 文档写清「违反时报什么错」。
- 验收：故意加一条违规 import → lint 当场红；移除 → 绿。

### 批 4：加 dependency-cruiser（用户要求后续加）

- 新增 devDependency，须在门禁设计 §6.1 登记表挂号（AGENTS §2.7）。
- 用途：比 ESLint 更强的能力——**检测任意层级的环**（ESLint 只能管我手写的规则，管不了"任何新环"）。
- 配置 `.dependency-cruiser.cjs`：`no-circular` 规则 + 分层规则，挂进 `check` 档。
- 验收：故意造一个环 → 红。

### 批 5：拆 `router.ts`（1843 行）

- 按职责拆：**接线**（入参校验、响应包装组装）与**编排**（版本核对、解析缓存、分页截断决策）分开。
- 判据来自立项条目：拆完后 `router.ts` 不再直接持有 `parseCache` 或 `CONFIG`。
- **风险**：`router.ts` 在性能守卫的 import 图覆盖范围内，拆分可能触发耗时项重测。**不得因此调基线**（须用户拍板）。
- 验收：`npm test` + `check:full` 全绿；性能守卫不因搬家而红（真红则先证是噪声或设计成本）。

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

批 1 → 批 2（解环）→ 批 3（ESLint 守卫，此时应首跑全绿）→ 批 4（dep-cruiser）→ 批 5（拆 router，最后做，风险最高）。

**批 3 必须在批 1、2 之后**，否则守卫首跑就红，会被当成"守卫坏了"。
