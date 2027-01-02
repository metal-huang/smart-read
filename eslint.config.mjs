/**
 * ESLint 扁平配置：
 * - TypeScript 类型感知档与异步正确性规则（error 级）；
 * - 复杂度与类型卫生规则（warn 级，由 lint 棘轮基线收敛）；
 * - 仓内自定义红线规则（error 级，不进棘轮）；
 * - 末尾挂 prettier 关闭与格式化冲突的规则。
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
    // 受控扫描白名单（/correct 第二批）：只扫描仓内受控源码/脚本目录与根配置 *.mjs/*.cjs，
    // 任意未跟踪的本地工具目录（.claude/.workbuddy/.session/.gitnexus/tmp 等）默认自动排除，
    // 不再靠不断追加黑名单追着新工具跑。
    ignores: [
      "**/*",
      "!src/",
      "!src/**",
      "!tests/",
      "!tests/**",
      "!bench/",
      "!bench/**",
      "!tools/",
      "!tools/**",
      "!gate/",
      "!gate/**",
      "!*.mjs",
      "!*.cjs",
      "tests/.tmp/**",
      "bench/corpus/**",
      "bench/out/**",
      "gate/.jscpd-out/**",
    ],
  },

  js.configs.recommended,
  // 类型感知档必须限定 files，否则会对 eslint.config.mjs 等非项目文件报错 "requires type information"。
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: ALL_TS })),

  {
    files: ALL_TS,
    languageOptions: {
      parserOptions: { project: ["./tsconfig.typecheck.json"] },
    },
    plugins: { sonarjs, "smart-read": smartRead },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // 复杂度与文件长度（warn 级，通过棘轮基线收敛）
      complexity: ["warn", 10],
      "max-lines-per-function": ["warn", { max: 100, skipBlankLines: true, skipComments: true }],
      "sonarjs/cognitive-complexity": ["warn", 15],
      "max-depth": ["warn", 4],
      "max-params": ["warn", 4],
      "max-lines": ["warn", { max: 500, skipBlankLines: true, skipComments: true }],
      "no-await-in-loop": "warn",
      // 异步正确性规则锁 error（未接住的 Promise 难以定位）
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // 类型卫生与风格类走 warn 级棘轮
      "@typescript-eslint/no-unnecessary-type-assertion": "warn",
      "@typescript-eslint/require-await": "warn",
      "prefer-const": "warn",
      "no-useless-assignment": "warn",
    },
  },

  // gate/*.mjs 与根配置是纯 Node 脚本，补充 Node/ES2022 全局变量
  {
    files: ["gate/**/*.mjs", "*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.es2022 } },
    rules: { "@typescript-eslint/no-unnecessary-type-assertion": "off" },
  },

  // 红线规则仅对 src 生效：bench 正当使用子进程，tests 的断言正则会命中结构模式；
  // 不整文件 ignore 以保留通用质量检查。
  {
    files: ["src/**/*.ts"],
    rules: {
      "smart-read/no-regex-markdown": "error",
      "smart-read/no-network": "error",
      "smart-read/no-exec": "error",
      "smart-read/no-array-from-codepoint": "error",
    },
  },

  // tests/bench 禁止裸 createSmartReadServer() / new Runtime()：
  // 裸构造会读入本机 ~/.smartread/config.json（将遥测或白名单配置串进用例）。
  // src/index.ts 的生产默认构造不在此列。
  {
    files: ["tests/**/*.ts", "bench/**/*.ts"],
    rules: {
      "smart-read/no-bare-runtime": "error",
    },
  },

  // 测试文件免除单文件行数上限，避免被迫拆分测试文件；其余质量与红线规则照常生效。
  {
    files: ["tests/**/*.ts"],
    rules: {
      "max-lines": "off",
    },
  },

  // 依赖方向守卫由 .dependency-cruiser.cjs 作为单一事实源统一执行（check / full 档均跑 check:deps），
  // 此处不再手写重复的 no-restricted-imports，避免新增分层目录时两套规则漂移。

  prettier, // 必须挂末位：关掉与 Prettier 打架的格式类规则
);
