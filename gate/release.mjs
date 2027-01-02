/**
 * 发布回归命令（docs/tech/发布流程.md 四步的可自动化三段）：
 *   默认（pnpm run release）：
 *     1/3 pack——prepack 先删 dist 再重建，tarball 结构自查（双入口 + ESM chunks 分片）；
 *     2/3 npm install -g——装完核对全局版本与 package.json 一致；
 *     3/3 协议冒烟——spawn 全局副本，stdio 上过三工具完整业务成功冒烟。
 *   隔离验证模式（--verify-pack [--print-tarball]）：
 *     单次 npm pack，把 tarball 离线装入仓库目录树之外的同级隔离目录（Node 无法向上解析仓内 devDependencies），
 *     核对解压后包内双入口与 dist/chunks/*.js 产物、验证消费者依赖隔离边界，并跑 CLI + MCP 三工具完整业务成功冒烟；
 *     不污染全局 npm；任何阶段失败均通过 try/finally 回收临时目录与 tarball；
 *     带 --print-tarball 时仅在全部通过后保留该已验 tarball 并将路径打印到 stdout，供 publish.yml 原包发布。
 * 零网络：install 只装本仓 tarball（--offline）；冒烟全程本机 stdio。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  resolveNpmInvocation,
  runVerifyPackLifecycle,
  verifyMcpInitAndOutline,
  verifyMcpSectionAndSearch,
} from "./release-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const FIXTURE = path.join(ROOT, "tests", "fixtures", "structured-3-levels.md");
const FIXTURE_HEADING = "# 架构总览";
const FIXTURE_BODY_SNIPPET = "三层架构与整体数据流";
const FIXTURE_QUERY = "网关";
const VERIFY_PACK = process.argv.includes("--verify-pack");
const PRINT_TARBALL = process.argv.includes("--print-tarball");

function runNpm(label, args, extra = {}) {
  const inv = resolveNpmInvocation(args);
  const r = spawnSync(inv.file, inv.args, {
    cwd: ROOT,
    encoding: "utf8",
    shell: inv.shell,
    timeout: 180_000,
    ...extra,
  });
  if (r.error) throw new Error(`${label}：进程启动失败（${r.error.message}）`);
  if (r.status !== 0) {
    throw new Error(`${label}：exit ${r.status} signal ${r.signal}\n${(r.stderr || r.stdout || "").slice(-2000)}`);
  }
  return r.stdout ?? "";
}

function parsePackEntry(rawJson) {
  const rawPacked = JSON.parse(rawJson);
  return Array.isArray(rawPacked) ? rawPacked[0] : Object.values(rawPacked)[0];
}

function verifyTarballManifest(packed) {
  if (!Array.isArray(packed?.files)) {
    throw new Error("npm pack --json 未返回 files 清单——结构自查无法执行（静默跳过等于守卫不存在）");
  }
  const have = packed.files.map((f) => f.path);
  const entry = packed.files.find((f) => f.path === "dist/index.js" || f.path.endsWith("/dist/index.js"));
  if (!entry) throw new Error("tarball 缺 dist/index.js——发布物不完整");
  if (entry.size === 0) throw new Error("dist/index.js 为空——疑似构建入口漏配");
  const cli = packed.files.find((f) => f.path === "dist/cli.js" || f.path.endsWith("/dist/cli.js"));
  if (!cli) throw new Error("tarball 缺 dist/cli.js——bin.smart-read 指向的 CLI 入口不在发布物里");
  if (cli.size === 0) throw new Error("dist/cli.js 为空——疑似构建入口漏配");
  const chunks = packed.files.filter((f) => /(^|\/)dist\/chunks\/[^/]+\.js$/.test(f.path));
  if (chunks.length === 0) throw new Error("tarball 缺 dist/chunks/*.js——ESM splitting 共享分片未打进发布物");
  const chunksSize = chunks.reduce((sum, f) => sum + f.size, 0);
  const totalBundleSize = entry.size + cli.size + chunksSize;
  if (totalBundleSize < 500_000) {
    throw new Error(`产物总大小仅 ${totalBundleSize} 字节——疑似退回未打包构建（bundle + chunks 应 >500KB）`);
  }
  if (have.some((p) => p === "dist/server.js" || p.endsWith("/dist/server.js"))) {
    throw new Error("tarball 出现 dist/server.js——bundle 产物不应有旧 tsc 残留混入");
  }
  const nested = have.filter((p) => p.includes("node_modules/"));
  if (nested.length) {
    throw new Error(`tarball 出现 node_modules 嵌套 ${nested.length} 处（首例 ${nested[0]}）——依赖应打进产物`);
  }
  console.error(
    `  结构自查：${have.length} 个文件，index.js ${(entry.size / 1024).toFixed(1)} KB / cli.js ${(cli.size / 1024).toFixed(1)} KB，${chunks.length} 个分片 ${(chunksSize / 1048576).toFixed(2)} MB（合 ${(totalBundleSize / 1048576).toFixed(2)} MB），无嵌套依赖`,
  );
}

function verifyInstalledArtifacts(pkgRoot) {
  const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  if (pkgJson.version !== PKG.version) {
    throw new Error(`包内版本 ${pkgJson.version} 与 package.json ${PKG.version} 不一致`);
  }
  const js = readFileSync(path.join(pkgRoot, "dist", "index.js"), "utf8");
  if (!js.startsWith("#!")) throw new Error("dist/index.js 缺 shebang——bin 直跑会挂");
  const cliJs = readFileSync(path.join(pkgRoot, "dist", "cli.js"), "utf8");
  if (!cliJs.startsWith("#!")) throw new Error("dist/cli.js 缺 shebang——smart-read 直跑会挂");
  if (!cliJs.includes("usage: smart-read")) {
    throw new Error("dist/cli.js 内容可疑——缺少 CLI 用法串");
  }
  const chunksDir = path.join(pkgRoot, "dist", "chunks");
  const chunkFiles = existsSync(chunksDir)
    ? readdirSync(chunksDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".js"))
        .map((e) => e.name)
    : [];
  if (chunkFiles.length === 0) throw new Error("已安装包缺 dist/chunks/*.js——共享分片未正确解压");
  const chunkTexts = chunkFiles.map((name) => readFileSync(path.join(chunksDir, name), "utf8"));
  const bundleText = [js, cliJs, ...chunkTexts].join("\n");
  if (!bundleText.includes("smart_read_outline")) {
    throw new Error("工具描述未内联进 bundle（产物里找不到 smart_read_outline）");
  }
  if (!bundleText.includes("@node-rs/jieba")) {
    throw new Error("jieba external 丢失——可选分词器被内联会破坏用户侧运行时探测");
  }
}

/** 确认隔离消费者环境无法向上解析开发仓库的 devDependencies（如 typescript）。 */
function verifyIsolationBoundary(pkgRoot) {
  const consumerRequire = createRequire(path.join(pkgRoot, "dist", "cli.js"));
  let leaked = false;
  try {
    consumerRequire.resolve("typescript");
    leaked = true;
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? err.code : "";
    if (code !== "MODULE_NOT_FOUND") {
      throw new Error(`隔离边界检查出现非预期异常：${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }
  if (leaked) throw new Error("隔离目录仍可解析开发依赖 typescript，未能脱离仓库 node_modules 树");
  console.error("  隔离边界：消费者环境无法解析仓内 devDependencies ✓");
}

function smokeCli(entry, cwd, env) {
  const ver = spawnSync(process.execPath, [entry, "--version"], { cwd, encoding: "utf8", timeout: 30_000, env });
  if (ver.error || ver.status !== 0 || !ver.stdout.includes(PKG.version)) {
    throw new Error(`CLI --version 冒烟失败（exit ${ver.status}）：${(ver.stderr || ver.stdout || "").slice(-500)}`);
  }
  const outline = spawnSync(process.execPath, [entry, FIXTURE], { cwd, encoding: "utf8", timeout: 30_000, env });
  if (outline.error || outline.status !== 0 || !outline.stdout.includes(FIXTURE_HEADING)) {
    throw new Error(
      `CLI outline 冒烟失败（exit ${outline.status}）：${(outline.stderr || outline.stdout || "").slice(-500)}`,
    );
  }
  console.error(`  CLI 冒烟：--version=${PKG.version}，outline 输出 ${outline.stdout.length} 字符`);
}

function sendMcpFrames(entry, cwd, env, frames) {
  const smoke = spawnSync(process.execPath, [entry, "serve"], {
    cwd,
    input: `${frames.map((f) => JSON.stringify(f)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 30_000,
    env,
  });
  if (smoke.error) throw new Error(`冒烟进程启动失败（${smoke.error.message}）`);
  if (smoke.status !== 0) {
    throw new Error(
      `server 退出异常（exit ${smoke.status} signal ${smoke.signal}）\nstderr 尾部：\n${(smoke.stderr || "").slice(-1500)}`,
    );
  }
  return smoke.stdout;
}

function smokeMcp(entry, cwd, env) {
  const initFrame = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "release-smoke", version: "0.0.0" },
    },
  };
  const round1Out = sendMcpFrames(entry, cwd, env, [
    initFrame,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "smart_read_outline", arguments: { path: FIXTURE } },
    },
  ]);
  const r1 = verifyMcpInitAndOutline(round1Out, FIXTURE_HEADING);
  console.error(`  server: ${r1.serverInfo}  protocol: ${r1.protocolVersion}`);
  console.error(`  tools/list：${r1.tools.join(" / ")}`);

  const round2Out = sendMcpFrames(entry, cwd, env, [
    initFrame,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "smart_read_section", arguments: { path: FIXTURE, section_line: 1, doc_version: r1.docVersion } },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "smart_read_search", arguments: { path: FIXTURE, query: FIXTURE_QUERY } },
    },
  ]);
  const r2 = verifyMcpSectionAndSearch(round2Out, r1.docVersion, FIXTURE_BODY_SNIPPET, FIXTURE_QUERY);
  console.error(
    `  三工具冒烟：outline ${r1.rawLength} 字符 / section ${r2.sectionLength} 字符 / search 命中 ${r2.shownHits} 条`,
  );
}

function runVerifyPack() {
  // 放在仓库目录树之外的同级隔离目录，避免 Node 向上查找撞到 <repo>/node_modules，同时不写系统公共 %TEMP%
  const isoRoot = path.join(path.dirname(ROOT), `.smart-read-release-smoke-${process.pid}-${Date.now()}`);
  const isoHome = path.join(isoRoot, "home");
  const env = { ...process.env, HOME: isoHome, USERPROFILE: isoHome };
  const packed = runVerifyPackLifecycle({
    pack: () => {
      console.error("== 1/3 npm pack（单次打包，校验通过后可直接原包发布）");
      const out = parsePackEntry(runNpm("pack", ["pack", "--json"]));
      if (out?.filename) console.error(`  ${out.filename}  ${(out.size / 1048576).toFixed(1)} MB`);
      return out;
    },
    tarballPath: (filename) => path.join(ROOT, filename),
    isoRoot,
    printTarball: PRINT_TARBALL,
    verifyManifest: verifyTarballManifest,
    prepareIsoDir: () => mkdirSync(isoHome, { recursive: true }),
    installIsolated: (dir, tgz) => {
      console.error("== 2/3 仓外隔离目录离线安装 tarball");
      runNpm("isolated-install", ["install", "--offline", "--no-audit", "--no-fund", "--prefix", dir, tgz], {
        cwd: dir,
        env,
      });
      return path.join(dir, "node_modules", PKG.name);
    },
    verifyInstalledArtifacts,
    verifyIsolationBoundary,
    smokeCli: (pkgRoot) => {
      console.error("== 3/3 隔离产物 CLI + MCP 三工具协议冒烟");
      smokeCli(path.join(pkgRoot, "dist", "cli.js"), isoRoot, env);
    },
    smokeMcp: (pkgRoot) => smokeMcp(path.join(pkgRoot, "dist", "cli.js"), isoRoot, env),
    removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
    removeFile: (file) => rmSync(file, { force: true }),
  });

  console.error("\n✓ 单包隔离冒烟全绿（未改写全局 npm）");
  if (PRINT_TARBALL) {
    process.stdout.write(`${packed.filename}\n`);
  }
}

function runGlobalRelease() {
  console.error("== 1/3 npm pack");
  const packed = parsePackEntry(runNpm("pack", ["pack", "--json"]));
  if (!packed?.filename) throw new Error("npm pack 未返回 tarball 文件名");
  const tgz = path.join(ROOT, packed.filename);
  console.error(`  ${packed.filename}  ${(packed.size / 1048576).toFixed(1)} MB`);
  try {
    verifyTarballManifest(packed);
    verifyInstalledArtifacts(ROOT);

    console.error("== 2/3 npm install -g");
    runNpm("install", ["install", "-g", tgz]);
  } finally {
    rmSync(tgz, { force: true });
  }
  const lsOut = runNpm("ls", ["ls", "-g", "--json", PKG.name]);
  const installed = JSON.parse(lsOut)?.dependencies?.[PKG.name]?.version;
  if (installed !== PKG.version) throw new Error(`全局版本 ${installed} 与 package.json ${PKG.version} 不一致`);
  console.error(`  ${PKG.name}@${installed} 已装入全局（tarball 已清）`);

  console.error("== 3/3 协议冒烟（stdio via smart-read serve）");
  const prefix = runNpm("prefix", ["prefix", "-g"]).trim();
  const entry = path.join(prefix, "node_modules", PKG.name, "dist", "cli.js");
  smokeMcp(entry, ROOT, process.env);

  console.error("\n✓ 三段全绿：tarball 结构完整、全局版本一致、三工具协议冒烟通过");
  console.error("  剩余人工步：客户端指向确认 + 真实 Agent 实弹（docs/tech/发布流程.md 第 3/4 步）");
}

try {
  if (VERIFY_PACK) {
    runVerifyPack();
  } else {
    runGlobalRelease();
  }
} catch (err) {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
