/**
 * 文档引用守卫（2026-10-07；2026-10-10 改判扩展；2026-12-12 扩本地相对断链检查）：
 * 守两类文档引用质量（全仓受控 .md，git ls-files）：
 *
 * A. 禁止引用本地待办目录 `docs/backlog/`（正文、行内代码与围栏代码块一律不豁免，AGENTS.md §3）：
 *    ① 链接：行内 `](…backlog/…)`、reference-style `[x]: …backlog/…`、URL 编码形 `backlog%2F`、
 *       以及 `](` / `]:` 后换行再接目的地的跨行形态（坐标报 opener 行）。
 *    ② 点名：「本地工程台账」字样、「台账」后紧跟 『「"" 引号、按 `_BACKLOG_` 样式命名的文件名。
 *
 * B. 禁止主仓本地相对链接断链（非围栏代码块内的行内/reference-style/跨行链接）：
 *    跳过 http(s)/mailto/file/纯 #anchor/<占位符>；对相对路径剥去 #anchor/?query、URL 解码后，
 *    以当前 .md 文件所在目录为基准校验 existsSync，目标文件不存在即判红。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FILES_ARG = process.argv.find((a) => a.startsWith("--files="))?.slice("--files=".length);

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

/** reference-style 定义行的 URL 段：`[x]: <../design/with space.md>` 或 `[x]: ../design/y.md` */
const REF_TARGET = /^\s*\[[^\]]*\]:\s*(<[^>\r\n]+>|\S+)/;
/** 条目点名形态（2026-10-10 改判）：逐行判，围栏代码块也不豁免 */
const MENTION = /本地工程台账|台账[『「“”"]|_BACKLOG_/;
/** 跨行形态的行首线索（2026-10-09 CR P2-1） */
const OPEN_INLINE = /\]\([ \t]*$/;
const OPEN_REF = /^\s*\[[^\]]*\]:[ \t]*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

/**
 * 扫描行内链接 `](destination ...)`：按 CommonMark 支持尖括号 `<path with space.md>`
 * 与非尖括号中的平衡圆括号 `foo(1).md`，避免简单 `[^)]*` 截断带括号路径或拆分尖括号内空格。
 */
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

function extractTargets(text) {
  const targets = extractInlineTargets(text);
  const ref = REF_TARGET.exec(text);
  if (ref) targets.push(ref[1].trim());
  return targets;
}

/** 单个链接目的地判 backlog 违规：原文或 URL 解码后含 backlog/ */
function targetIsBacklog(dest) {
  if (dest.includes("backlog/")) return true;
  try {
    return decodeURIComponent(dest).includes("backlog/");
  } catch {
    return /backlog%2f/i.test(dest);
  }
}

/** 先处理 `<...>` 包裹（允许内部空格），再剥除普通形态后的标题段与 `#anchor` / `?query` */
function normalizeLocalPath(rawDest) {
  const trimmed = rawDest.trim();
  let unwrapped;
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close <= 1) return null;
    unwrapped = trimmed.slice(1, close).trim();
  } else {
    unwrapped = trimmed.split(/\s+/)[0] ?? "";
  }
  if (!unwrapped || unwrapped.startsWith("#")) return null;
  if (/^(https?:|mailto:|file:|data:|tel:|conversation:)/i.test(unwrapped)) return null;
  if (/[<>]/.test(unwrapped)) return null;
  const withoutFrag = unwrapped.split("#")[0].split("?")[0];
  if (!withoutFrag) return null;
  try {
    return decodeURIComponent(withoutFrag);
  } catch {
    return withoutFrag;
  }
}

function findBrokenLocalTargets(targets, baseDir) {
  const broken = [];
  for (const raw of targets) {
    if (targetIsBacklog(raw)) continue;
    const localPath = normalizeLocalPath(raw);
    if (!localPath) continue;
    if (!existsSync(resolve(baseDir, localPath))) broken.push(raw);
  }
  return broken;
}

function collectLineTargets(lines, i) {
  const direct = extractTargets(lines[i]);
  if (direct.length > 0) return direct;
  if (!OPEN_INLINE.test(lines[i]) && !OPEN_REF.test(lines[i])) return [];
  for (let extra = 1; extra <= 2 && i + extra < lines.length; extra++) {
    const joined = extractTargets(lines.slice(i, i + extra + 1).join("\n"));
    if (joined.length > 0) return joined;
  }
  return [];
}

function checkFile(rel, backlogBad, brokenBad) {
  const absFile = resolve(ROOT, rel);
  const baseDir = dirname(absFile);
  const lines = readFileSync(absFile, "utf8").split("\n");
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }

    if (MENTION.test(line)) {
      backlogBad.push(`${rel}:${i + 1}`);
      continue;
    }
    const targets = collectLineTargets(lines, i);
    if (targets.some(targetIsBacklog)) {
      backlogBad.push(`${rel}:${i + 1}`);
      continue;
    }
    // 本地断链只校验非围栏代码块内的真实 markdown 链接，避免代码片段里的示例路径误报
    if (!fenceChar && targets.length > 0) {
      for (const broken of findBrokenLocalTargets(targets, baseDir)) {
        brokenBad.push(`${rel}:${i + 1} -> ${broken}`);
      }
    }
  }
}

function check() {
  const files = listMarkdown();
  const backlogBad = [];
  const brokenBad = [];
  for (const rel of files) {
    checkFile(rel, backlogBad, brokenBad);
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
  if (backlogBad.length || brokenBad.length) process.exit(1);
  console.log(`文档引用守卫：${files.length} 个受控 .md 无 backlog 引用且无本地断链 ✓`);
}

check();
