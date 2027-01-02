/**
 * 文档引用守卫（2026-10-07；2026-10-10 改判扩展；2026-12-12 扩本地相对断链；2027-01-01 断链改 mdast + 增本机路径防泄）：
 * 守三类文档引用质量（全仓受控 .md，git ls-files）：
 *
 * A. 禁止引用本地待办目录 `docs/backlog/`（正文、行内代码与围栏代码块一律不豁免，AGENTS.md §3）：
 *    ① 链接：行内 `](…backlog/…)`、reference-style `[x]: …backlog/…`、URL 编码形 `backlog%2F`、
 *       以及 `](` / `]:` 后换行再接目的地的跨行形态（坐标报 opener 行）。
 *    ② 点名：「本地工程台账」字样、「台账」后紧跟 『「"" 引号、按 `_BACKLOG_` 样式命名的文件名。
 *
 * B. 禁止主仓本地相对链接断链（改用 remark-parse / mdast 提取真实 link / image / definition 节点，
 *    自动豁免行内代码、缩进代码块与围栏代码块）：
 *    跳过 http(s)/mailto/file/纯 #anchor/<占位符>；对相对路径剥去 #anchor/?query、URL 解码后，
 *    以当前 .md 文件所在目录为基准校验 existsSync，目标文件不存在即判红。
 *
 * C. 禁止受控文档泄露本机绝对路径（AGENTS.md §3「开源后读者不该需要任何本机路径」）：
 *    高置信拦截 `file:///C:/...`、本机盘符用户/工作站目录（`C:\Users\...`、`D:\Proj\...` 等）与
 *    `/Users/<name>/...`、`/home/<name>/...`，同时放行文档示例占位（如 `D:/repo/docs/prd.md`、
 *    `file:///D:/...`、`C:\Users\<user>\...`）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FILES_ARG = process.argv.find((a) => a.startsWith("--files="))?.slice("--files=".length);
const mdParser = unified().use(remarkParse).use(remarkFrontmatter, ["yaml", "toml"]);

function listMarkdown() {
  if (FILES_ARG !== undefined) return FILES_ARG.split(",").filter(Boolean);
  const out = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "*.md"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return filesGuard(out);
}

/** ls-files 输出转义路径（quotePath 未生效？）时拒绝继续——与 fixture-hashes 同一纪律 */
function filesGuard(out) {
  const files = out.split("\n").filter(Boolean);
  const quoted = files.filter((f) => f.startsWith('"'));
  if (quoted.length) {
    console.error(`文档引用守卫：git ls-files 输出了转义路径，拒绝继续：\n  - ${quoted.join("\n  - ")}`);
    process.exit(1);
  }
  return files;
}

/** reference-style 定义行的 URL 段（供原始行扫 backlog/ 用，代码块内同样不豁免） */
const REF_TARGET = /^\s*\[[^\]]*\]:\s*(<[^>\r\n]+>|\S+)/;
/** 条目点名形态（2026-10-10 改判）：逐行判，围栏代码块也不豁免 */
const MENTION = /本地工程台账|台账[『「“”"]|_BACKLOG_/;
/** 跨行形态的行首线索（2026-10-09 CR P2-1） */
const OPEN_INLINE = /\]\([ \t]*$/;
const OPEN_REF = /^\s*\[[^\]]*\]:[ \t]*$/;
/** 高置信本机绝对路径泄露指纹（带 g 标志逐个候选判定，避免同行前一个占位示例掩盖后一个真实路径） */
const LOCAL_PATH_LEAKS = [
  /file:\/\/\/[A-Za-z]:\/(?!\.\.\.)[^\s`"'<>)]*/gi,
  /file:\/\/\/(?:Users|home)\/(?!<)[^\s`"'<>)]*/gi,
  /(?:^|[\s(`"'[=])[A-Za-z]:[\\/](?:Users|Proj|dev-tools|SkillsRepo|c-junction)[\\/](?!<)[^\s`"'<>)]+/gi,
  /(?:^|[\s(`"'[=])\/(?:Users|home)\/(?!<|(?:you|user|alice|bob|runner|example)\b)[A-Za-z0-9._-]+\/[^\s`"'<>)]+/g,
];

/** 识别带显式网络/非文件协议（http/https/ftp/mailto/data/tel/conversation 等）或协议相对（//host/...）的外部网络目标 */
const isNetworkUrl = (dest) => dest.startsWith("//") || (/^[a-z][a-z0-9+.-]*:/i.test(dest) && !/^file:/i.test(dest));
/** 识别任意带显式协议（含 file:）或协议相对的 URI（均非仓内相对路径） */
const isAnyUri = (dest) => dest.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(dest);

const unwrapAngleDest = (rawDest) => {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close > 1) return trimmed.slice(1, close).trim();
  }
  return trimmed;
};

function extractInlineTargets(text) {
  const targets = [];
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf("](", idx);
    if (open === -1) break;
    let p = open + 2;
    while (p < text.length && (text[p] === " " || text[p] === "\t" || text[p] === "\n" || text[p] === "\r")) p++;
    if (p >= text.length) break;
    if (text[p] === "<") {
      const close = text.indexOf(">", p + 1);
      if (close === -1) {
        idx = p + 1;
        continue;
      }
      const endParen = text.indexOf(")", close + 1);
      if (endParen === -1) {
        idx = close + 1;
        continue;
      }
      targets.push(text.slice(p, close + 1));
      idx = endParen + 1;
      continue;
    }
    const start = p;
    let depth = 0;
    while (p < text.length) {
      const ch = text[p];
      if (ch === "\\" && p + 1 < text.length) {
        p += 2;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        break;
      }
      p++;
    }
    const closeParen = text.indexOf(")", p);
    if (closeParen === -1) {
      idx = p + 1;
      continue;
    }
    const dest = text.slice(start, p).trim();
    if (dest) targets.push(dest);
    idx = closeParen + 1;
  }
  return targets;
}

function extractRawTargets(text) {
  const targets = extractInlineTargets(text);
  const ref = REF_TARGET.exec(text);
  if (ref) targets.push(ref[1].trim());
  return targets;
}

/** 单个链接目的地判 backlog 违规：仅排除外部网络 URL（保留对本地 file:/// URI 与相对路径的拦截） */
function targetIsBacklog(dest) {
  const unwrapped = unwrapAngleDest(dest);
  if (isNetworkUrl(unwrapped)) return false;
  if (unwrapped.includes("backlog/")) return true;
  try {
    return decodeURIComponent(unwrapped).includes("backlog/");
  } catch {
    return /backlog%2f/i.test(unwrapped);
  }
}

function normalizeLocalPath(rawDest) {
  const unwrapped = unwrapAngleDest(rawDest);
  if (!unwrapped || unwrapped.startsWith("#")) return null;
  if (isAnyUri(unwrapped)) return null;
  if (/[<>]/.test(unwrapped)) return null;
  const withoutFrag = unwrapped.split("#")[0].split("?")[0];
  if (!withoutFrag) return null;
  try {
    return decodeURIComponent(withoutFrag);
  } catch {
    return withoutFrag;
  }
}

function collectLineTargets(lines, i) {
  const direct = extractRawTargets(lines[i]);
  if (direct.length > 0) return direct;
  if (!OPEN_INLINE.test(lines[i]) && !OPEN_REF.test(lines[i])) return [];
  for (let extra = 1; extra <= 2 && i + extra < lines.length; extra++) {
    const joined = extractRawTargets(lines.slice(i, i + extra + 1).join("\n"));
    if (joined.length > 0) return joined;
  }
  return [];
}

/** 遍历 mdast 提取所有真实 link / image / definition 节点的 (url, line) */
function collectMdastLinks(content) {
  const tree = mdParser.parse(content);
  const links = [];
  const stack = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if ((node.type === "link" || node.type === "image" || node.type === "definition") && typeof node.url === "string") {
      links.push({ url: node.url, line: node.position?.start?.line ?? 1 });
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return links;
}

function findLocalPathLeak(line) {
  for (const pattern of LOCAL_PATH_LEAKS) {
    for (const m of line.matchAll(pattern)) {
      const hit = m[0].trim();
      // 占位符豁免仅限当前候选：若该候选紧跟 `<placeholder>` 则跳过当前命中，继续检查同行后续候选
      const after = line.slice((m.index ?? 0) + m[0].length);
      if (/^<[^>\s]+>/.test(after)) continue;
      return hit;
    }
  }
  return null;
}

function checkFile(rel, backlogBad, brokenBad, leakBad) {
  const absFile = resolve(ROOT, rel);
  const baseDir = dirname(absFile);
  const content = readFileSync(absFile, "utf8");
  const lines = content.split(/\r?\n/);

  // A + C：原始行扫（代码块不豁免）
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (MENTION.test(line) || collectLineTargets(lines, i).some(targetIsBacklog)) {
      backlogBad.push(`${rel}:${i + 1}`);
    }
    const leak = findLocalPathLeak(line);
    if (leak) leakBad.push(`${rel}:${i + 1} -> ${leak}`);
  }

  // B：mdast 提取真实链接节点校验本地相对断链
  for (const { url, line } of collectMdastLinks(content)) {
    if (targetIsBacklog(url)) continue;
    const localPath = normalizeLocalPath(url);
    if (!localPath) continue;
    if (!existsSync(resolve(baseDir, localPath))) {
      brokenBad.push(`${rel}:${line} -> ${url}`);
    }
  }
}

function check() {
  const files = listMarkdown();
  const backlogBad = [];
  const brokenBad = [];
  const leakBad = [];
  for (const rel of files) {
    checkFile(rel, backlogBad, brokenBad, leakBad);
  }
  if (backlogBad.length) {
    console.error(
      `文档引用守卫：仓内 .md 引用了本地待办目录的内容（链接或条目点名）：\n  - ${backlogBad.join("\n  - ")}`,
    );
    console.error(
      "AGENTS.md §3：主仓受控 .md 不得引用本地待办目录的内容——链接、条目名引用、条目文件名都不写；需要提及时只描述事件本身。",
    );
  }
  if (brokenBad.length) {
    console.error(`文档引用守卫：发现主仓本地相对断链（目标文件不存在）：\n  - ${brokenBad.join("\n  - ")}`);
    console.error("请修正相对路径层级（如 docs/tech/impl/ 引用 docs/design/ 须写 ../../design/）或更新目标文件名。");
  }
  if (leakBad.length) {
    console.error(`文档引用守卫：发现本机绝对路径泄露（开源文档不得包含本机目录）：\n  - ${leakBad.join("\n  - ")}`);
    console.error("请改用仓内相对路径或明显占位路径（如 D:/repo/docs/prd.md、C:\\Users\\<user>\\...）。");
  }
  if (backlogBad.length || brokenBad.length || leakBad.length) process.exit(1);
  console.log(`文档引用守卫：${files.length} 个受控 .md 无 backlog 引用、无本地断链、无本机路径泄露 ✓`);
}

check();
