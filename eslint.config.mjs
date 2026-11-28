/**
 * ESLint 扁平配置（门禁设计 §4/§5）。**批 3 装上依赖后才可加载**——本文件 import 了
 * typescript-eslint / sonarjs 等尚未安装的包，批 1 阶段只是静态存在，不进气息链。
 * 阈值出处：G18 五项复杂度（warn 级进棘轮）、G12 单文件 500 行、G11 类型感知档、
 * G19 红线 error 且不进棘轮、G30① 红线执行器、G30④ 豁免必须带理由。
 */
import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";
import smartRead from "./gate/eslint-rules/index.mjs";

const ALL_TS = ["src/**/*.ts", "tests/**/*.ts", "bench/**/*.ts", "tools/**/*.ts"];

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "bench/corpus/**",
      ".ref-github/**",
      "tests/.tmp/**",
      ".gitnexus/**", // GitNexus 工具生成物，自带 .gitignore 但 ESLint 不看它——漏列会把 run.cjs 报 9 条 no-undef 卡死所有提交
      ".session/**", // 本地会话记录目录（2026-10-05 起进 .gitignore）——漏列时任何会话快照里的 TS 都会把 lint 棘轮打红（2026-10-07 实测：审查快照曾把 warn 顶到 247 > 基线 126）
    ],
  },

  js.configs.recommended,
  // 类型感知档必须**限定 files**：直接展开会把 typed 规则套到 eslint.config.mjs 这类
  // 非项目文件上，ESLint 10 当场报 "requires type information"（首跑实测）。
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: ALL_TS })),

  {
    files: ALL_TS,
    languageOptions: {
      parserOptions: { project: ["./tsconfig.typecheck.json"] },
    },
    plugins: { sonarjs, "smart-read": smartRead },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // 复杂度五项（G18；前三为 skill 默认，后二为本设计追加）——warn 级，靠棘轮收敛而非拦提交
      complexity: ["warn", 10],
      "max-lines-per-function": ["warn", { max: 100, skipBlankLines: true, skipComments: true }],
      "sonarjs/cognitive-complexity": ["warn", 15],
      "max-depth": ["warn", 4],
      "max-params": ["warn", 4],
      "max-lines": ["warn", { max: 500, skipBlankLines: true, skipComments: true }], // G12
      "no-await-in-loop": "warn",
      // 正确性类锁 error（本项目全异步，未接住的 Promise 是最难查的那类故障）
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // 类型卫生与风格类降 warn 走棘轮：存量 91 处非空断言主要在测试里（G18 的分层原则——
      // 正确性拦提交，其余靠基线收敛，否则首跑即红、门禁当天就被绕过）
      "@typescript-eslint/no-unnecessary-type-assertion": "warn",
      "@typescript-eslint/require-await": "warn",
      "prefer-const": "warn",
      "no-useless-assignment": "warn",
    },
  },

  // gate/*.mjs 与根配置是纯 Node 脚本，js.configs.recommended 不认 Node 全局（首跑 58 条 no-undef）
  {
    files: ["gate/**/*.mjs", "*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.es2022 } },
    rules: { "@typescript-eslint/no-unnecessary-type-assertion": "off" },
  },

  // 红线只对 src 生效（G30①）：bench/verify-perf.ts 与 measure-perf.ts 正当使用子进程，
  // tests 里的断言正则会正当命中结构模式。不 ignore 整个文件，否则通用质量检查一起丢。
  {
    files: ["src/**/*.ts"],
    rules: {
      "smart-read/no-regex-markdown": "error",
      "smart-read/no-network": "error",
      "smart-read/no-exec": "error",
    },
  },

  // 缺陷 2 守门（2026-10-06）：tests/bench 禁止裸 createSmartReadServer() / new Runtime()——
  // 裸构造会读执行机本人的 ~/.smartread/config.json（遥测/白名单/首行开关串进用例）。
  // src/index.ts 的生产裸构造是正当默认，不在此列。
  {
    files: ["tests/**/*.ts", "bench/**/*.ts"],
    rules: {
      "smart-read/no-bare-runtime": "error",
    },
  },

  // ── 依赖方向守卫（DESIGN 批 3.5，2026-11-28；落地记见
  // docs/tech/impl/20261128_IMPL_src分层批3.5依赖方向守卫.md）────────────────────────
  // 用 ESLint 内置 no-restricted-imports 表达 src 分层，零新增依赖。error 级：违规直接
  // 拦 lint，不进 warning 棘轮（gate/lint_baseline.json 只数 warn）。批 1/3 已把跨层边清零，
  // 本组规则首跑应全绿。注意：ESLint 的 rules 按 config 对象整体覆盖、不逐项合并，故同一
  // 文件作用域只在此定义一次本规则（禁止项并进同一个 patterns 数组，勿拆成重叠的 config 块）。
  {
    // 1) util 是最底层地基：不得 import 任何业务层（search/pipeline/cli/router/server）。
    files: ["src/util/**/*.ts", "src/util/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "../search/**",
                "../../search/**",
                "../pipeline/**",
                "../../pipeline/**",
                "../cli/**",
                "../../cli/**",
                "../router.js",
                "../../router.js",
                "../server.js",
                "../../server.js",
              ],
              message: "util 是跨层纯工具地基，不得 import 任何业务层（search/pipeline/cli/router/server）。",
            },
          ],
        },
      ],
    },
  },
  {
    // 2) search 与 pipeline 同级，禁止互相 import；也不得反向 import cli。
    files: ["src/search/**/*.ts", "src/search/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["../pipeline/**", "../../pipeline/**"],
              message: "search 与 pipeline 是同级业务层，禁止互相 import；共享纯工具请放 src/util/。",
            },
            {
              group: ["../cli/**", "../../cli/**"],
              message: "cli 只能依赖业务层，业务层不得反向 import cli。",
            },
          ],
        },
      ],
    },
  },
  {
    // 2') pipeline 与 search 同级，禁止互相 import；也不得反向 import cli。
    files: ["src/pipeline/**/*.ts", "src/pipeline/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["../search/**", "../../search/**"],
              message: "pipeline 与 search 是同级业务层，禁止互相 import；共享纯工具请放 src/util/。",
            },
            {
              group: ["../cli/**", "../../cli/**"],
              message: "cli 只能依赖业务层，业务层不得反向 import cli。",
            },
          ],
        },
      ],
    },
  },
  {
    // 3) 根层业务模块 router/server 也不得反向 import cli。
    files: ["src/router.ts", "src/server.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["./cli/**", "../cli/**"],
              message: "cli 只能依赖业务层，业务层不得反向 import cli。",
            },
          ],
        },
      ],
    },
  },
  {
    // 4) types.ts 是最底层类型模块（纯类型 + 既有哨兵常量 UNVERIFIED_DOC_VERSION）：不得
    // import 任何 src 内模块（相对导入一律拦）。该哨兵常量由本地 `export const` 定义、并非
    // import 而来，不受本规则影响。
    files: ["src/types.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["./**"],
              message: "types.ts 只放纯类型与本地哨兵常量 UNVERIFIED_DOC_VERSION，不得 import 任何 src 内模块。",
            },
          ],
        },
      ],
    },
  },

  prettier, // 必须挂末位：关掉与 Prettier 打架的格式类规则
);
