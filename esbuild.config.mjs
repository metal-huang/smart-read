/**
 * 发布物 bundle（2026-10-12，esbuild 直用——用户拍板：esbuild / 不 minify / sourcemap 随发）。
 * 2026-11-14 起是**两个** bundle（配套 CLI 落地，DESIGN 20261114_配套CLI与MCP能力对齐 §5.4）：
 * - `dist/index.js` —— 兼容的独立 stdio 服务入口（可直接 `node dist/index.js`）
 * - `dist/cli.js`   —— 统一可执行入口 `bin.smart-read`（CLI 阅读 + `smart-read serve` 启 stdio 服务）
 * 两者共用 src 业务模块，但各自带独立 shebang，故不能合成单入口。
 * 依赖打进产物、dependencies 清空，用户安装不再展开 16MB 依赖树。
 * 类型检查照走 tsc（tsconfig.typecheck.json），本文件只管产物。
 * 仅 @node-rs/jieba 保持 external：可选分词器，运行时 import 探测 + createRequire(cwd)
 * 二段解析（src/search/wordTokenizer.ts），打进产物会破坏用户侧按字面量探测的语义；
 * 探测失败回退 ICU 的既有用例照跑。node 内置模块由 platform=node 自动 external。
 * `chardet`（2026-11-16 可选编码探测器，DESIGN 20261116 非UTF8编码处理 §四）同样 external：
 * 零依赖选配，运行时 import 探测 + createRequire(cwd)（src/pipeline/encodingDetector.ts），
 * 绝不打包进 dist——发布物仍不带任何第三方编码库。
 */
import { readFileSync, rmSync } from "node:fs";
import { build } from "esbuild";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// 旧 tsc 多文件产物自清：dist 只留两个 bundle，防残留文件混进 tarball
rmSync("dist", { recursive: true, force: true });

await build({
  // 两个入口各自成 bundle：dist/cli.js 是统一的 `smart-read` 可执行命令（CLI + `smart-read serve`），
  // dist/index.js 保留为直接 `node dist/index.js` 的兼容 stdio 入口。
  // 两者共用 src 业务模块，但各自带独立 shebang，故不能合成单入口。
  // 用 { in, out } 形态而不是字符串数组：outdir 会保留 src/cli/index.ts 的目录层级
  // 产出 dist/cli/index.js，而 package.json 的 bin 要的是 dist/cli.js。
  entryPoints: [
    { in: "src/index.ts", out: "index" },
    { in: "src/cli/index.ts", out: "cli" },
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outdir: "dist",
  sourcemap: true,
  minify: false,
  define: {
    __SMART_READ_VERSION__: JSON.stringify(pkg.version),
  },
  // 不加 banner shebang：两个入口源文件各自自带一行，esbuild 原样保留在产物首行；
  // 再加 banner 会出双 shebang，Node 只剥第一行，第二行直接语法错误（release 冒烟 2026-10-12 实逮）
  external: ["@node-rs/jieba", "@node-rs/jieba/*", "chardet"],
  logLevel: "info",
});
