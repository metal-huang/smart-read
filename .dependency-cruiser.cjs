/**
 * dependency-cruiser 配置（src 分层与依赖方向守卫的单一事实源）。
 *
 * 按真实解析出的依赖图判定，不受相对路径深度与动态 `await import(...)` 限制。
 * 原 eslint.config.mjs 中重复维护的 `no-restricted-imports` 已删除，避免双真源漂移；
 * 新增任何 `src/<sub-dir>/` 时若未登记进本拓扑，`no-unclassified-src-dir` 会直接判红。
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "任何文件级循环依赖都禁止。",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-unclassified-src-dir",
      severity: "error",
      comment:
        "src/ 下新建子目录必须在 .dependency-cruiser.cjs 登记其分层拓扑（已知目录：util/session/search/pipeline/orchestrate/cli），禁止被引用。",
      from: {},
      to: {
        path: "^src/[^/]+/",
        pathNot: "^src/(util|session|search|pipeline|orchestrate|cli)/",
      },
    },
    {
      name: "no-unclassified-src-dir-from",
      severity: "error",
      comment:
        "src/ 下未登记的新子目录同样禁止向外依赖已登记模块（孤立 0 边目录由 tests/unit/depGuard.test.ts 目录白名单兜底）。",
      from: {
        path: "^src/[^/]+/",
        pathNot: "^src/(util|session|search|pipeline|orchestrate|cli)/",
      },
      to: {},
    },
    {
      name: "util-no-business",
      severity: "error",
      comment:
        "src/util/** 是跨层纯工具地基层，不得依赖任何业务层（search/pipeline/orchestrate/cli/router/server）。允许依赖 config 等叶子模块。",
      from: { path: "^src/util/" },
      to: {
        path: "^src/(search|pipeline|orchestrate|cli)/|^src/router\\.ts$|^src/server\\.ts$",
      },
    },
    {
      name: "search-pipeline-separation",
      severity: "error",
      comment: "src/search/** 与 src/pipeline/** 是同级业务层，禁止互相依赖。",
      from: { path: "^src/search/" },
      to: { path: "^src/pipeline/" },
    },
    {
      name: "pipeline-search-separation",
      severity: "error",
      comment: "src/pipeline/** 与 src/search/** 是同级业务层，禁止互相依赖。",
      from: { path: "^src/pipeline/" },
      to: { path: "^src/search/" },
    },
    {
      name: "leaf-layers-no-orchestrate",
      severity: "error",
      comment:
        "search / pipeline / session 是下层业务与缓存模块，不得反向依赖编排/路由层（orchestrate/router/server）。",
      from: { path: "^src/(search|pipeline|session)/" },
      to: { path: "^src/orchestrate/|^src/router\\.ts$|^src/server\\.ts$" },
    },
    {
      name: "orchestrate-sibling-isolation",
      severity: "error",
      comment:
        "三工具编排（orchestrate/outline.ts、section.ts、search.ts）彼此独立，禁止互相依赖；共享编排逻辑放 docLoad.ts。",
      from: { path: "^src/orchestrate/(outline|section|search)\\.ts$" },
      to: { path: "^src/orchestrate/(outline|section|search)\\.ts$" },
    },
    {
      name: "business-no-cli",
      severity: "error",
      comment:
        "业务与编排层（search/pipeline/util/session/orchestrate/router/server）不得依赖 src/cli/**；cli 是顶层入口，只能它依赖业务层。",
      from: {
        path: "^src/(search|pipeline|util|session|orchestrate)/|^src/router\\.ts$|^src/server\\.ts$",
      },
      to: { path: "^src/cli/" },
    },
    {
      name: "types-orphan",
      severity: "error",
      comment: "src/types.ts 是纯类型 + 哨兵常量的叶子模块，不得依赖任何 src 内模块。",
      from: { path: "^src/types\\.ts$" },
      to: { path: "^src/", pathNot: "^src/types\\.ts$" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "node_modules" },
    // 动态 import（await import(...)）默认就被解析；tsPreCompilationDeps 让 import type 也进图。
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
