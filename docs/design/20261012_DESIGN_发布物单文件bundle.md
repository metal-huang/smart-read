# DESIGN · 发布物单文件 bundle（esbuild）

日期：2026-10-12 · 来源：部署排查实测（安装后 16.4MB，主因 npm 把依赖整树嵌套进包内
node_modules）+ 赛道构建链普查（本地克隆 8 个 TS 仓：2 个 tsup bundle 但 dependencies
原样保留——bundle 不省安装体积；3 个 tsc 多文件。收益要拿到必须依赖迁 devDeps + 打进产物）。

## 方案（用户拍板：esbuild 直用 / 不 minify / sourcemap 随发）

- 构建链：`npm run build` = `node esbuild.config.mjs`。entry `src/index.ts`、bundle、
  platform node、format esm、target node20、outfile `dist/index.js`、sourcemap true、
  minify false、external `@node-rs/jieba`（含子路径）。构建前自清 dist，防旧 tsc 残留混进 tarball。
- shebang 不用 banner：`src/index.ts` 自带一行，esbuild 原样保留在产物首行；再加 banner
  出双 shebang，Node 只剥第一行、第二行语法错误（`npm run release` 冒烟 2026-10-12 实逮后修）。
- 依赖处置：5 个原运行时依赖（`@modelcontextprotocol/sdk`、`zod`、`unified`、
  `remark-parse`、`remark-frontmatter`）迁 devDependencies；`dependencies: {}`。
  `@node-rs/jieba` 维持 devDep + external：可选分词器，运行时 `import` 探测 +
  `createRequire(cwd)` 二段解析（`src/search/wordTokenizer.ts`），打进产物会破坏
  用户侧按字面量探测的语义；探测失败回退 ICU 的既有用例照跑。
- 类型检查与测试门禁不动：typecheck 照走 `tsc`（`tsconfig.typecheck.json`），vitest 跑
  src。src 模块结构零改动，不迁就打包器。
- `bin` / `files` 不变（bin 指 `dist/index.js`；files = dist + README）。npm 安装时给
  bin 目标设执行位，shebang 直跑。

## 依赖登记

devDependencies +1：`esbuild@^0.28`（登记见
[门禁体系 §6.1](20260921_DESIGN_代码基线与门禁体系.md)；esbuild 的 postinstall 被本机
allow-scripts 策略拦时二进制经 optionalDependencies 平台包照常工作，`npx esbuild --version`
可自验）。迁移的 5 个包随迁登记（同表）。

## 影响面

- `gate/release.mjs` 结构自查改口：bundle 体积门槛（>500KB，防退回 tsc 时 index.js
  退化成 1.5KB 入口壳）、禁 `dist/server.js` 残留混入、产物内容三查（shebang / 工具描述
  内联 / jieba external 字面量保留）。
- [发布流程](../tech/发布流程.md) 产物结构与体积描述同步。
- 各 MCP 客户端配置指向 `dist/index.js` 不变，零改动。

## 验收口径

照台账条目：tarball ≤5MB（**实测 0.6MB**，2026-10-12）；安装后无 node_modules 嵌套
（**实测 3.0MB，嵌套已消失**，原 16.1MB）；`dependencies: {}`；`npm run check` 全绿；
jieba 探测/回退用例照过；`npm run release` 三段全绿（2026-10-12 实测通过）。
