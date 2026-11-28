/**
 * dependency-cruiser 配置（DESIGN src 分层与依赖方向守 · 批 4，2026-11-28）。
 * 落地记见 docs/tech/impl/20261128_IMPL_src分层批4dependency-cruiser.md
 *
 * 为什么在 ESLint no-restricted-imports（批 3.5）之外还要这一层：
 * ESLint 的 patterns 只到人手写的两层相对路径（`../`、`../../`），三层深子目录的违规不报；
 * 且 `await import(...)` 不被 no-restricted-imports 检查。dependency-cruiser 按真实解析出的
 * 依赖图判定，不受 import 写法与目录深度限制，正好兜住这两类缺口。
 *
 * 只做依赖方向守卫，不引运行时依赖、不碰业务源码。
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
      name: "util-no-business",
      severity: "error",
      comment:
        "src/util/** 是跨层纯工具地基层，不得依赖任何业务层（search/pipeline/cli/router/server）。允许依赖 config 等叶子模块。",
      from: { path: "^src/util/" },
      to: {
        path: "^src/(search|pipeline|cli)/|^src/router\\.ts$|^src/server\\.ts$",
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
      name: "business-no-cli",
      severity: "error",
      comment: "业务层（search/pipeline/util/router/server）不得依赖 src/cli/**；cli 是顶层入口，只能它依赖业务层。",
      from: {
        path: "^src/(search|pipeline|util)/|^src/router\\.ts$|^src/server\\.ts$",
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
