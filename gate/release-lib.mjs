/**
 * 发布验证纯逻辑与跨平台进程/资源管理辅助（供 gate/release.mjs 与单元测试共用）：
 * - 跨平台 npm 调用解析（执行文件与参数数组分离，优先定位 npm-cli.js 统一 shell:false，
 *   Windows 回退亦对含空格参数安全引用）；
 * - MCP 三工具响应解包与严格业务契约校验（按 error 字段存在性判失败、校验 12 位十六进制 doc_version
 *   与跨轮版本一致、校验正文与搜索结果内容）；
 * - 单包隔离验证生命周期编排（准备失败亦回收目录、目录与 tarball 清理互不阻断且不覆盖主异常）。
 */
import { existsSync } from "node:fs";
import path from "node:path";

/** 工具集硬约束（AGENTS.md §2.1）：只认三件套，多一个少一个都是发布事故 */
export const RELEASE_TOOL_NAMES = ["smart_read_outline", "smart_read_section", "smart_read_search"];

/** 真实 doc_version 契约（src/session/parseCache.ts）：12 位小写十六进制版本戳 */
export const DOC_VERSION_PATTERN = /^[0-9a-f]{12}$/;

/** Windows cmd.exe 回退路径下对含空白或特殊字符的参数加双引号，避免拆参 */
const quoteWinShellArg = (arg) => (/[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

/**
 * 解析跨平台 npm 调用形态：优先通过当前 node 直跑 npm-cli.js（遍历 execDir 与 PATH，
 * 双平台统一 shell:false，零引号/空格/DEP0190 隐患）；找不到时回退到可执行名 + 参数数组分离形式。
 * @param {string[]} args
 * @param {{ platform?: string, execPath?: string, env?: NodeJS.ProcessEnv, fileExists?: (p: string) => boolean }} [opts]
 * @returns {{ file: string, args: string[], shell: boolean }}
 */
export function resolveNpmInvocation(args, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const fileExists = opts.fileExists ?? existsSync;
  const execDir = path.dirname(execPath);
  const candidates = [];
  if (typeof env.npm_execpath === "string" && /npm-cli\.c?js$/i.test(env.npm_execpath)) {
    candidates.push(env.npm_execpath);
  }
  candidates.push(
    path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  );
  const rawPath = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of rawPath.split(sep).filter(Boolean)) {
    candidates.push(path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
  }
  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return { file: execPath, args: [candidate, ...args], shell: false };
    }
  }
  if (platform === "win32") {
    return { file: "npm.cmd", args: args.map(quoteWinShellArg), shell: true };
  }
  return { file: "npm", args: [...args], shell: false };
}

/**
 * 解析 stdio JSON-RPC 行流。
 * @param {string} stdout
 */
export function parseJsonRpcMessages(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const findResponse = (msgs, id, label) => {
  const msg = msgs.find((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  if (!msg) throw new Error(`${label} 无响应`);
  if (msg.error) throw new Error(`${label} 报错：${JSON.stringify(msg.error)}`);
  return msg.result;
};

/**
 * 解包工具调用的 SmartRead envelope 并验证严格业务成功契约（AGENTS.md §2.6 & parseCache.ts）：
 * 1. `error` 字段必须完全缺席（含空串 / null 一律按业务失败判红）；
 * 2. `doc_version` 必须为 12 位小写十六进制真实版本戳（拒绝哨兵或畸形串）。
 * @param {any} result
 * @param {string} toolName
 */
export function unwrapToolEnvelope(result, toolName) {
  if (result?.isError) throw new Error(`${toolName} 协议层返回 isError：${JSON.stringify(result.content)}`);
  const text = (result?.content ?? []).map((c) => c.text ?? "").join("");
  if (!text.trim()) throw new Error(`${toolName} 返回空内容`);
  let env;
  try {
    env = JSON.parse(text);
  } catch (err) {
    throw new Error(`${toolName} 返回非 JSON 内容：${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!env || typeof env !== "object") {
    throw new Error(`${toolName} 响应不是合法 envelope 对象`);
  }
  if (Object.prototype.hasOwnProperty.call(env, "error")) {
    throw new Error(`${toolName} 返回 in-band 业务失败（存在 error 字段）：${JSON.stringify(env.error)}`);
  }
  if (typeof env.doc_version !== "string" || !DOC_VERSION_PATTERN.test(env.doc_version)) {
    throw new Error(`${toolName} 响应 doc_version 不符合 12 位十六进制契约：${JSON.stringify(env.doc_version)}`);
  }
  return { env, rawLength: text.length };
}

/**
 * 校验首轮 MCP 握手（initialize + tools/list + smart_read_outline），返回真实 12 位 doc_version。
 * @param {string} stdout
 * @param {string} expectedHeading
 * @returns {{ serverInfo: string, protocolVersion: string, tools: string[], docVersion: string, rawLength: number }}
 */
export function verifyMcpInitAndOutline(stdout, expectedHeading) {
  const msgs = parseJsonRpcMessages(stdout);
  const init = findResponse(msgs, 1, "initialize");
  const list = findResponse(msgs, 2, "tools/list");
  const tools = (list?.tools ?? []).map((t) => t.name).sort();
  if (tools.length !== RELEASE_TOOL_NAMES.length || !RELEASE_TOOL_NAMES.every((n) => tools.includes(n))) {
    throw new Error(`工具集不是三件套：${tools.join(", ") || "（空）"}`);
  }
  const outlineRes = findResponse(msgs, 3, "tools/call smart_read_outline");
  const { env, rawLength } = unwrapToolEnvelope(outlineRes, "smart_read_outline");
  const outlineText = env?.payload?.structure?.outline;
  if (typeof outlineText !== "string" || !outlineText.includes(expectedHeading)) {
    throw new Error(`smart_read_outline 目录缺少预期标题 "${expectedHeading}"`);
  }
  return {
    serverInfo: init?.serverInfo?.name ?? "?",
    protocolVersion: init?.protocolVersion ?? "?",
    tools,
    docVersion: env.doc_version,
    rawLength,
  };
}

/**
 * 校验次轮 MCP 冒烟（smart_read_section + smart_read_search 均业务成功，版本戳与首轮一致，
 * 且交付了真实正文片段与搜索结果行）。
 * @param {string} stdout
 * @param {string} expectedDocVersion
 * @param {string} expectedBodySnippet
 * @param {string} expectedSearchSnippet
 */
export function verifyMcpSectionAndSearch(stdout, expectedDocVersion, expectedBodySnippet, expectedSearchSnippet) {
  const msgs = parseJsonRpcMessages(stdout);
  findResponse(msgs, 1, "initialize (round 2)");
  const secRes = findResponse(msgs, 2, "tools/call smart_read_section");
  const sec = unwrapToolEnvelope(secRes, "smart_read_section");
  if (sec.env.doc_version !== expectedDocVersion) {
    throw new Error(`smart_read_section doc_version 漂移：预期 ${expectedDocVersion}，实际 ${sec.env.doc_version}`);
  }
  const content = sec.env?.payload?.content;
  if (typeof content !== "string" || !content.includes(expectedBodySnippet)) {
    throw new Error(`smart_read_section 正文缺少预期片段 "${expectedBodySnippet}"`);
  }
  const searchRes = findResponse(msgs, 3, "tools/call smart_read_search");
  const search = unwrapToolEnvelope(searchRes, "smart_read_search");
  if (search.env.doc_version !== expectedDocVersion) {
    throw new Error(`smart_read_search doc_version 漂移：预期 ${expectedDocVersion}，实际 ${search.env.doc_version}`);
  }
  const shown = search.env?.payload?.shown_hits;
  if (typeof shown !== "number" || shown < 1) {
    throw new Error(`smart_read_search 未返回有效命中（shown_hits=${String(shown)}）`);
  }
  const resultsText = search.env?.payload?.results;
  if (typeof resultsText !== "string" || !resultsText.includes(expectedSearchSnippet)) {
    throw new Error(`smart_read_search 结果文本缺少预期片段 "${expectedSearchSnippet}"`);
  }
  return { sectionLength: sec.rawLength, shownHits: shown };
}

/**
 * 单包隔离验证生命周期编排：
 * - 一旦进入目录准备即接管回收责任（防止部分创建后泄漏）；
 * - 隔离目录与 tarball 清理各自独立 try/catch，互不阻断；
 * - 若业务阶段与清理阶段同时报错，保留主异常并在消息与 cause 中汇总清理失败，绝不吞掉原错。
 * @param {{
 *   pack: () => { filename: string, size: number, files?: unknown[] },
 *   tarballPath: (filename: string) => string,
 *   isoRoot: string,
 *   printTarball: boolean,
 *   verifyManifest: (packed: any) => void,
 *   prepareIsoDir: (isoRoot: string) => void,
 *   installIsolated: (isoRoot: string, tgz: string) => string,
 *   verifyInstalledArtifacts: (pkgRoot: string) => void,
 *   verifyIsolationBoundary: (pkgRoot: string) => void,
 *   smokeCli: (pkgRoot: string) => void,
 *   smokeMcp: (pkgRoot: string) => void,
 *   removeDir: (dir: string) => void,
 *   removeFile: (file: string) => void,
 * }} deps
 */
export function runVerifyPackLifecycle(deps) {
  const packed = deps.pack();
  if (!packed?.filename) throw new Error("npm pack 未返回 tarball 文件名");
  const tgz = deps.tarballPath(packed.filename);
  let verified = false;
  let isoAttempted = false;
  let primaryError = null;
  const cleanupErrors = [];
  try {
    deps.verifyManifest(packed);
    isoAttempted = true;
    deps.prepareIsoDir(deps.isoRoot);
    const pkgRoot = deps.installIsolated(deps.isoRoot, tgz);
    deps.verifyInstalledArtifacts(pkgRoot);
    deps.verifyIsolationBoundary(pkgRoot);
    deps.smokeCli(pkgRoot);
    deps.smokeMcp(pkgRoot);
    verified = true;
  } catch (err) {
    primaryError = err;
  } finally {
    if (isoAttempted) {
      try {
        deps.removeDir(deps.isoRoot);
      } catch (err) {
        cleanupErrors.push(`清理隔离目录失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const keepTarball = verified && deps.printTarball && cleanupErrors.length === 0;
    if (!keepTarball) {
      try {
        deps.removeFile(tgz);
      } catch (err) {
        cleanupErrors.push(`清理 tarball 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (primaryError !== null) {
    if (cleanupErrors.length === 0) throw primaryError;
    const baseMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    throw new Error(`${baseMsg}（另附清理异常：${cleanupErrors.join("；")}）`, { cause: primaryError });
  }
  if (cleanupErrors.length > 0) {
    throw new Error(cleanupErrors.join("；"));
  }
  return packed;
}
