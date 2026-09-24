/**
 * ESLint 扁平配置（门禁设计 §4/§5）。**批 3 装上依赖后才可加载**——本文件 import 了
 * typescript-eslint / sonarjs 等尚未安装的包，批 1 阶段只是静态存在，不进气息链。
 * 阈值出处：G18 五项复杂度（warn 级进棘轮）、G12 单文件 500 行、G11 类型感知档、
 * G19 红线 error 且不进棘轮、G30① 红线执行器、G30④ 豁免必须带理由。
 */
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";
import smartRead from "./gate/eslint-rules/index.mjs";

const ALL_TS = ["src/**/*.ts", "tests/**/*.ts", "bench/**/*.ts"];

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "bench/corpus/**"] },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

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
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": "error", // 本项目全异步 + 信封要求永不抛业务异常，未接住的 Promise 最难查
      "@typescript-eslint/no-misused-promises": "error",
    },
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

  prettier, // 必须挂末位：关掉与 Prettier 打架的格式类规则
);
