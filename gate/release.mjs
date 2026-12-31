/**
 * 发布回归命令（docs/tech/发布流程.md 四步的可自动化三段）：
 *   1/3 pack——prepack 先删 dist 再重建，tarball 结构自查（入口壳 + 工具描述载体）；
 *   2/3 npm install -g——装完核对全局版本与 package.json 一致；
 *   3/3 协议冒烟——spawn 全局副本，stdio 上过 initialize → tools/list → tools/call outline。
 * 用法：pnpm run release
 * 不覆盖的人工步：各客户端指向确认、真实 Agent 实弹——协议通 ≠ 用得好。
 * 零网络：install 只装本仓 tarball；冒烟全程本机 stdio。
 * Windows 注：npm 是 .cmd shim，Node ≥18.20 下 spawnSync 无 shell 起 .cmd 直接 EINVAL，
 * 故 npm 调用统一走 shell:true（参数均为无空格路径，拼接安全）。
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const FIXTURE = path.join(ROOT, "tests", "fixtures", "structured-3-levels.md");
/** 工具集硬约束（AGENTS.md §2.1）：只认三件套，多一个少一个都是发布事故 */
const TOOL_NAMES = ["smart_read_outline", "smart_read_section", "smart_read_search"];
const SHELL = process.platform === "win32";

const die = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

function run(label, command) {
  const r = spawnSync(command, { cwd: ROOT, encoding: "utf8", shell: SHELL, timeout: 180_000 });
  if (r.error) die(`${label}：进程启动失败（${r.error.message}）`);
  if (r.status !== 0)
    die(`${label}：exit ${r.status} signal ${r.signal}\n${(r.stderr || r.stdout || "").slice(-2000)}`);
  return r.stdout ?? "";
}

// ---- 1/3 pack ----
console.error("== 1/3 npm pack");
const rawPacked = JSON.parse(run("pack", "npm pack --json"));
const packed = Array.isArray(rawPacked) ? rawPacked[0] : Object.values(rawPacked)[0];
if (!packed?.filename) die("npm pack 未返回 tarball 文件名");
const tgz = path.join(ROOT, packed.filename);
console.error(`  ${packed.filename}  ${(packed.size / 1048576).toFixed(1)} MB`);
if (!Array.isArray(packed.files)) die("npm pack --json 未返回 files 清单——结构自查无法执行（静默跳过等于守卫不存在）");
{
  const have = packed.files.map((f) => f.path);
  const entry = packed.files.find((f) => f.path === "dist/index.js" || f.path.endsWith("/dist/index.js"));
  if (!entry) die("tarball 缺 dist/index.js——发布物不完整");
  if (entry.size === 0) die("dist/index.js 为空——疑似构建入口漏配");
  const cli = packed.files.find((f) => f.path === "dist/cli.js" || f.path.endsWith("/dist/cli.js"));
  if (!cli) die("tarball 缺 dist/cli.js——bin.smart-read 指向的 CLI 入口不在发布物里");
  if (cli.size === 0) die("dist/cli.js 为空——疑似构建入口漏配");
  const chunks = packed.files.filter((f) => /(^|\/)dist\/chunks\/[^/]+\.js$/.test(f.path));
  if (chunks.length === 0) die("tarball 缺 dist/chunks/*.js——ESM splitting 共享分片未打进发布物");
  const chunksSize = chunks.reduce((sum, f) => sum + f.size, 0);
  const totalBundleSize = entry.size + cli.size + chunksSize;
  if (totalBundleSize < 500_000)
    die(`产物总大小仅 ${totalBundleSize} 字节——疑似退回未打包构建（bundle + chunks 应 >500KB）`);
  if (have.some((p) => p === "dist/server.js" || p.endsWith("/dist/server.js")))
    die("tarball 出现 dist/server.js——bundle 产物不应有旧 tsc 残留混入");
  const nested = have.filter((p) => p.includes("node_modules/"));
  if (nested.length) die(`tarball 出现 node_modules 嵌套 ${nested.length} 处（首例 ${nested[0]}）——依赖应打进产物`);
  console.error(
    `  结构自查：${have.length} 个文件，index.js ${(entry.size / 1024).toFixed(1)} KB / cli.js ${(cli.size / 1024).toFixed(1)} KB，${chunks.length} 个分片 ${(chunksSize / 1048576).toFixed(2)} MB（合 ${(totalBundleSize / 1048576).toFixed(2)} MB），无嵌套依赖`,
  );
  // 产物内容自查（prepack 刚重建，本地 dist 即 tarball 内容）：双入口 shebang、工具描述内联、可选依赖 external 保留
  const js = readFileSync(path.join(ROOT, "dist", "index.js"), "utf8");
  if (!js.startsWith("#!")) die("dist/index.js 缺 shebang——bin 直跑会挂");
  const cliJs = readFileSync(path.join(ROOT, "dist", "cli.js"), "utf8");
  if (!cliJs.startsWith("#!")) die("dist/cli.js 缺 shebang——smart-read 直跑会挂");
  const chunkTexts = chunks.map((f) => {
    const relPath = f.path.replace(/^.*?(dist\/chunks\/[^/]+\.js)$/, "$1");
    return readFileSync(path.join(ROOT, relPath), "utf8");
  });
  const bundleText = [js, cliJs, ...chunkTexts].join("\n");
  if (!bundleText.includes("smart_read_outline")) die("工具描述未内联进 bundle（产物里找不到 smart_read_outline）");
  if (!bundleText.includes("@node-rs/jieba")) die("jieba external 丢失——可选分词器被内联会破坏用户侧运行时探测");
  if (!cliJs.includes("usage: smart-read")) die("dist/cli.js 内容可疑——缺少 CLI 用法串");
}

// ---- 2/3 install -g ----
console.error("== 2/3 npm install -g");
run("install", `npm install -g "${tgz}"`);
rmSync(tgz, { force: true });
const lsOut = run("ls", `npm ls -g --json ${PKG.name}`);
const installed = JSON.parse(lsOut)?.dependencies?.[PKG.name]?.version;
if (installed !== PKG.version) die(`全局版本 ${installed} 与 package.json ${PKG.version} 不一致`);
console.error(`  ${PKG.name}@${installed} 已装入全局（tarball 已清）`);

// ---- 3/3 协议冒烟 ----
console.error("== 3/3 协议冒烟（stdio via smart-read serve）");
const prefix = run("prefix", "npm prefix -g").trim();
const entry = path.join(prefix, "node_modules", PKG.name, "dist", "cli.js");
const frames = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "release-smoke", version: "0.0.0" },
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "smart_read_outline", arguments: { path: FIXTURE } } },
];
const smoke = spawnSync(process.execPath, [entry, "serve"], {
  input: frames.map((f) => JSON.stringify(f)).join("\n") + "\n",
  encoding: "utf8",
  timeout: 30_000,
});
if (smoke.error) die(`冒烟进程启动失败（${smoke.error.message}）`);
if (smoke.status !== 0)
  die(
    `server 退出异常（exit ${smoke.status} signal ${smoke.signal}）\nstderr 尾部：\n${(smoke.stderr || "").slice(-1500)}`,
  );

const msgs = smoke.stdout
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null; // stdout 里的非协议行（正常应为空）直接忽略
    }
  })
  .filter(Boolean);
const byId = (id) => msgs.find((m) => m.id === id && (m.result !== undefined || m.error !== undefined));

const init = byId(1);
if (!init) die("initialize 无响应");
if (init.error) die(`initialize 报错：${JSON.stringify(init.error)}`);
console.error(`  server: ${init.result?.serverInfo?.name ?? "?"}  protocol: ${init.result?.protocolVersion ?? "?"}`);

const list = byId(2);
if (!list) die("tools/list 无响应");
if (list.error) die(`tools/list 报错：${JSON.stringify(list.error)}`);
const tools = (list.result?.tools ?? []).map((t) => t.name).sort();
if (tools.length !== TOOL_NAMES.length || !TOOL_NAMES.every((n) => tools.includes(n)))
  die(`工具集不是三件套：${tools.join(", ") || "（空）"}`);
console.error(`  tools/list：${tools.join(" / ")}`);

const call = byId(3);
if (!call) die("tools/call 无响应");
if (call.error) die(`tools/call 报错：${JSON.stringify(call.error)}`);
if (call.result?.isError) die(`outline 调用失败：${JSON.stringify(call.result.content)}`);
const text = (call.result?.content ?? []).map((c) => c.text ?? "").join("");
if (!text.trim()) die("outline 返回空内容");
console.error(`  outline 冒烟：返回 ${text.length} 字符`);

console.error("\n✓ 三段全绿：tarball 结构完整、全局版本一致、协议冒烟通过");
console.error("  剩余人工步：客户端指向确认 + 真实 Agent 实弹（docs/tech/发布流程.md 第 3/4 步）");
