/**
 * 发布物单文件 bundle（2026-10-12，esbuild 直用——用户拍板：esbuild / 不 minify / sourcemap 随发）。
 * tsc 按文件编译 → 单文件 dist/index.js；依赖打进产物、dependencies 清空，
 * 用户安装不再展开 16MB 依赖树。类型检查照走 tsc（tsconfig.typecheck.json），本文件只管产物。
 * 仅 @node-rs/jieba 保持 external：可选分词器，运行时 import 探测 + createRequire(cwd)
 * 二段解析（src/search/wordTokenizer.ts），打进产物会破坏用户侧按字面量探测的语义；
 * 探测失败回退 ICU 的既有用例照跑。node 内置模块由 platform=node 自动 external。
 */
import { rmSync } from "node:fs";
import { build } from "esbuild";

// 旧 tsc 多文件产物自清：dist 只留单文件 bundle，防残留文件混进 tarball
rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/index.js",
  sourcemap: true,
  minify: false,
  // 不加 banner shebang：src/index.ts 自带一行，esbuild 原样保留在产物首行；
  // 再加 banner 会出双 shebang，Node 只剥第一行，第二行直接语法错误（release 冒烟 2026-10-12 实逮）
  external: ["@node-rs/jieba", "@node-rs/jieba/*"],
  logLevel: "info",
});
