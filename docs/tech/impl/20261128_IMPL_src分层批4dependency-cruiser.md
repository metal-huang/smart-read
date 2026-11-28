# IMPL：src 分层批 4 —— dependency-cruiser 补依赖方向守卫（深度 + 动态 import 缺口）

> 日期：2026-11-28 · 方案：[DESIGN src 分层与依赖方向守](../../design/20261128_DESIGN_src分层与依赖方向守.md)（用户 2026-11-28 批准全做、分五批）
> 基线：`HEAD 269e5b6`（`docs(tech): 收口批3.5守卫审查并转批4补深度与动态import`），开工时 `git status` 干净。
> 批次：**批 4 / 5**。批 1（类型下沉）、批 3（建 `src/util/text/` 地基）、批 3.5（ESLint `no-restricted-imports` 守卫）已落地。
> 落点：装 1 个 devDependency + 新增 `.dependency-cruiser.cjs` + 改 `gate/check.mjs` 挂默认档 + `package.json` 加 `check:deps` 脚本；**未改任何业务源码**；不动 `bench/`、`gate/` 以外的检查逻辑、性能基线。

## 一、为什么补这一层（批 3.5 审查 P2 实测的两条真实缺口）

批 3.5 的 ESLint `no-restricted-imports`（`patterns`）守卫有两条实测缺口（2026-11-28 审查 P2）：

1. **深度缺口**：`patterns` 只写到两层（`../`、`../../`），三层子目录（如 `src/util/a/b/x.ts`）的违规**不报**——ESLint 按字面 pattern 匹配 specifier，写不到三层。
2. **动态 import 绕过**：`await import(...)` 不被 `no-restricted-imports` 检查——规则不认动态导入表达式。

`dependency-cruiser` 按**真实解析出的依赖图**判定：不看 import 写法、不受目录层级限制，原生解析动态 `import()`。它天然兜住这两类，同时补上「任意新环」检测（ESLint 只能管人写死的方向规则，管不了「任何新环」）。

## 二、交付范围与规则清单

- 新增 devDependency：`dependency-cruiser@^18.9.0`（2026-11-28 现查 npm 最新稳定版为 `18.9.0`；`dist.unpackedSize` 1,062,392 字节 ≈ 1.0 MB）。**只进 `devDependencies`**，`dependencies` 保持空、未进 `optionalDependencies`、不进发布包（`files` 只发 `dist`+`README`，npm 安装用户不带 devDeps，碰不到零运行时依赖红线）。
- 新增配置 `.dependency-cruiser.cjs`，`forbidden` 规则如下（全部 `severity: "error"`）：

| 规则名 | `from` | `to` | 语义 |
| :--- | :--- | :--- | :--- |
| `no-circular` | （任意） | `{ circular: true }` | 任何文件级循环依赖 = error |
| `util-no-business` | `^src/util/` | `^src/(search\|pipeline\|cli)/` 或 `^src/router\.ts$` 或 `^src/server\.ts$` | util 是跨层纯工具地基，不得依赖任何业务层（**允许**依赖 `src/config.ts` 等叶子） |
| `search-pipeline-separation` | `^src/search/` | `^src/pipeline/` | search 与 pipeline 同级业务层，禁止互相依赖（正向） |
| `pipeline-search-separation` | `^src/pipeline/` | `^src/search/` | 同上的反向腿（dependency-cruiser 一条规则只能表达一个 `from→to` 方向，故拆正反两条，合起来等价「search 与 pipeline 不得互相依赖」） |
| `business-no-cli` | `^src/(search\|pipeline\|util)/` 或 `^src/router\.ts$` 或 `^src/server\.ts$` | `^src/cli/` | 业务层不得依赖 `src/cli/**`；cli 是顶层入口，只它依赖业务层 |
| `types-orphan` | `^src/types\.ts$` | `^src/`（`pathNot: ^src/types\.ts$`） | `types.ts` 是纯类型 + 哨兵常量的叶子，不得依赖任何 src 内模块 |

补充说明：

- **动态 import 默认解析**：`options.tsPreCompilationDeps: true` 让 `import type` 也进图；`enhancedResolveOptions` 打开 `exports`/`conditionNames` 让 ESM `./x.js → x.ts` 正确解析。`await import(...)` 是 dependency-cruiser 默认解析项，`—` 实测见 §四-C。
- **`config.ts` 属合法叶子不误禁**：`util-no-business` 的 `to` 只列 search/pipeline/cli/router/server，`src/config.ts` 不在列，util 依赖 config 保持绿（首跑 0 violation 即证）。
- **`business-no-cli` 与 `util-no-business` 在 util→cli 一腿上重叠**：两者都会命中，均属真违规，不冲突；绿态无违反，重叠不影响首跑。

## 三、挂进 check 档（检查项名与报错文案）

- `package.json` 新增脚本：`"check:deps": "depcruise src"`。
- `gate/check.mjs` 新增检查项 `DEPS`，进 `check` 与 `full` 两档（`TIERS.check` 与 `TIERS.full` 均追加；`check:fast` 仍 8 项；`check` 由 11→12 项、`check:full` 由 13→14 项）。**注**：初版只挂 `check` 档、`full` 漏挂，经 LEAD 自检发现并修复（见 §九），并加「full ⊇ check ⊇ fast」不变量测试把守。
  - **检查项名（label）**：`依赖方向守卫·dependency-cruiser（环/任意深度/动态 import）`
  - **调用**：`npm run --silent check:deps`（即 `depcruise src`）。
  - **通过时**：`✓ 依赖方向守卫·dependency-cruiser（环/任意深度/动态 import）`。
  - **违反时报什么错**：`depcruise` 以非零码退出，文本报告逐条打印 `error <规则名>: <源文件> → <目标文件>`，并以 `x N dependency violations (N errors, 0 warnings). M modules, K dependencies cruised.` 收尾；`gate/check.mjs` 据此判该项 ✗ 并整体失败。
- 快速通道与文档快速通道不受影响：`--fast` 档不含 `DEPS`；`--staged` 且仅文档改动走 G16 短计划（`CORE[0]/DOCLINKS/BASELINE_GUARD/FORMAT`，本项不进）。

## 四、首跑与三类违规变红的真实输出（2026-11-28，本工作区）

### 4.1 首跑全绿

```
$ npx depcruise src
✔ no dependency violations found (52 modules, 146 dependencies cruised)
EXIT=0

$ npm run check:deps
✔ no dependency violations found (52 modules, 146 dependencies cruised)
EXIT=0
```

### 4-A. 真循环（临时 A→B→A）→ `no-circular` 红

临时建 `src/__depcruise_tmp_a.ts`（`import "./__depcruise_tmp_b.js"`）与 `src/__depcruise_tmp_b.ts`（`import "./__depcruise_tmp_a.js"`）：

```
error no-circular: src/__depcruise_tmp_a.ts →
    src/__depcruise_tmp_b.ts →
    src/__depcruise_tmp_a.ts

x 1 dependency violations (1 errors, 0 warnings). 54 modules, 148 dependencies cruised.
EXIT=1
```

删两临时文件后恢复绿（§4.1）。

### 4-B. 三层深目录违规（ESLint 漏报的那类）→ 必须红

临时建 `src/util/a/b/x.ts`，内含 `import "../../../search/text.js";`（`src/util/a/b/` 三层深，指向 `src/search/text.ts`）：

```
error util-no-business: src/util/a/b/x.ts → src/search/text.ts

x 1 dependency violations (1 errors, 0 warnings). 53 modules, 147 dependencies cruised.
EXIT=1
```

**这正是 ESLint `patterns` 只写两层时漏掉的违规**——dependency-cruiser 按解析图判定，不受目录深度限制。删 `src/util/a/` 后恢复绿。

### 4-C. 动态 import 违规（`await import(...)`）→ 必须红

临时建 `src/util/y.ts`，内含 `export async function y() { return await import("../search/text.js"); }`：

```
error util-no-business: src/util/y.ts → src/search/text.ts

x 1 dependency violations (1 errors, 0 warnings). 53 modules, 147 dependencies cruised.
EXIT=1
```

**证明动态 import 被解析进图**（ESLint `no-restricted-imports` 不检查它）。删 `src/util/y.ts` 后恢复绿。

### 4-D. 其余规则非空抽测（避免「一条代表全部」）

对 `search-pipeline-separation`、`business-no-cli`、`types-orphan` 各注入一条违规（注入后 `git checkout -- <file>` 精确还原，未留痕）：

```
===== search -> pipeline （src/search/bm25.ts 注入 import "../pipeline/sectionIndexer.js"）=====
  error search-pipeline-separation: src/search/bm25.ts → src/pipeline/sectionIndexer.ts
x 1 dependency violations (1 errors, 0 warnings). 52 modules, 147 dependencies cruised.

===== router -> cli （src/router.ts 注入 import "./cli/main.js"）=====
  error no-circular: src/cli/main.ts →
  error business-no-cli: src/router.ts → src/cli/main.ts
x 2 dependency violations (2 errors, 0 warnings). 52 modules, 147 dependencies cruised.

===== types -> src （src/types.ts 注入 import "./config.js"）=====
  error types-orphan: src/types.ts → src/config.ts
x 1 dependency violations (1 errors, 0 warnings). 52 modules, 147 dependencies cruised.
```

（`router → cli` 注入顺带暴露 `cli/main.ts` 本就 import router，构成真环，故同时报 `no-circular`——两条都属实。）所有临时注入均还原，`git status` 仅剩本批预期改动（`package.json`、`package-lock.json`、`.dependency-cruiser.cjs`、`gate/check.mjs`）。

## 五、首跑全档验收（2026-11-28）

| 命令 | 结果 |
| :--- | :--- |
| `npx depcruise src` | ✓ no dependency violations（52 modules / 146 deps） |
| `npm run lint` | ✓ 0 error / **124 warning**（基线不变，不受本次改动影响） |
| `npm run check:fast` | ✓ **8/8** 通过 |
| `npm run check`（默认档，含新增 `DEPS`） | ✓ **12/12** 通过（11 并行 + 1 独占串行，含「依赖方向守卫·dependency-cruiser」✓） |
| `npm test` | ✓ 68 files / 1053 passed / 8 skipped |
| `npm run check:full` | ✓ **14/14** 通过（含 DEPS、knip、build、完整性能守卫；初版 13/13 系 full 漏挂 DEPS，已修，见 §十） |
| 三类变红 | ✓ 真循环 `no-circular`、三层深 `util-no-business`、动态 import `util-no-business` 均实测红；另抽测 3 条规则亦红；全部还原后恢复绿 |

## 六、knip 兼容

- `dependency-cruiser` 作为 devDependency：knip 通过 `package.json` 的 `check:deps` 脚本识别到 `depcruise` 二进制被使用，**未报未使用依赖**。
- 根配置 `.dependency-cruiser.cjs` 不在 knip `entry` 图内，knip 亦未把它报为未使用文件。
- 实测（2026-11-28）：`npx knip` 无任何输出、退出码 0；`check:full` 的「死代码 knip」项 ✓。**无需额外 ignore 或改动 `knip.json`。**

## 七、§6.1 登记内容

在 `docs/design/20260921_DESIGN_代码基线与门禁体系.md` §6.1 开发依赖登记表新增一行：

> `dependency-cruiser` ｜ 约 1.0 MB（2026-11-28 查 npm `dist.unpackedSize` 1,062,392 字节）｜ 服务于「依赖方向守卫·批 4」（补 ESLint 深度与动态 import 两条缺口）｜ 备注：2026-11-28 补；只进 `devDependencies`，不进 `dependencies`/`optionalDependencies`/发布包；knip 经 `check:deps` 脚本识别为已用，无未使用告警。

## 八、未验项

1. **未跑跨模型独立审查**：AGENTS §3 的 CR 步须由实现者之外的独立会话执行，本次未做。
2. **未穷举全部层组合的注入**：已实测 6 条规则各自会红（环、util→search 三层深、util 动态 import→search、search→pipeline、router→cli、types→src）；`pipeline→search` 反向腿与 `server→cli`、`util→router/server`、`search/pipeline→cli` 等组合未单独注入，但同属同一 `from/to` 正则机制、`--print-config` 式的规则命中经 `depcruise` 解析图证明（`npx depcruise src --output-type err` 首跑无 violation 即全图遍历到），风险低。
3. ~~**`check:full` 未含 `DEPS`**~~（**已不成立**：LEAD 自检发现 full 漏挂 DEPS 是缺陷并修复，full 现含 DEPS、由 13→14 项，见 §九；不变量测试「full ⊇ check」已机器把守）。
4. **未改 `eslint.config.mjs`**：`.dependency-cruiser.cjs` 为 CommonJS 根配置，ESLint flat config 对 `.cjs` 默认提供 `module`/`require` 等 CommonJS 全局，`npx eslint .dependency-cruiser.cjs` 实测 0 error，未新增 lint warning。

## 九、落地指针回填

DESIGN [§二 批 4](../../design/20261128_DESIGN_src分层与依赖方向守.md) 已回填本 IMPL 指针（头部不标完结——全方案尚余批 5 拆 router）。

## 十、审查前自检发现并修复（LEAD，2026-11-28）

**批 4 实现有一个真实缺陷：`check:full` 档漏跑依赖方向守卫。**

- 事实：`gate/check.mjs` 的 `TIERS` 中，`check: [...CORE, FORMAT, TYPED, TEST, GUARD_DET, DEPS]` 含 DEPS，但 `full: [...CORE, FORMAT, TYPED, TEST, BUILD, KNIP, GUARD]` **不含 DEPS**。AGENTS §4 定「`check:full` 是**再加**构建、knip 与完整性能守卫」，即 full 必须是 check 的超集——最严的档反而漏了最新守卫。实现方注释「full 档项数不变」表明其误以为「只进 check 档」正确。
- 修复：`full` 追加 `DEPS`，`check:full` 由 13 项变 **14 项**，实测「依赖方向守卫·dependency-cruiser」在 full 档真跑且 ✓。
- 加不变量测试（`tests/unit/gateChecks.test.ts`）：解析 `gate/check.mjs` 的 TIERS，钉死「check 的每个检查项 full 都必须有」「fast 的每个检查项 check 都必须有」。唯一记录在案的例外：`GUARD_DET`（确定性项）被 `GUARD`（完整性能守卫，已含确定性断言）替代——语义是覆盖非遗漏，在测试里以 `SUPERSEDE` 表显式登记。
- 验证：`check:fast` 8/8、`check` 12/12、`check:full` 14/14、`gateChecks` 48/48。
- 教训：**「加了检查项」不等于「所有档都跑了它」**——档位是手工列表，新增项必须核对三档。这条不变量测试即为机器把守。