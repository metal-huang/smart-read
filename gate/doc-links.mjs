/**
 * 文档引用守卫（2026-10-07；2026-10-10 改判扩展）：仓内 .md 不引用本地待办目录 `docs/backlog/` 的
 * 内容——开源读者看不到该目录（AGENTS.md §3，原「只写条目名」约定作废）。拦两类形态：
 * ① 链接：行内 `](…backlog/…)`、reference-style 定义行 `[x]: …backlog/…`、URL 编码形 `backlog%2F`
 *    （先归一化再判），以及 `](` / `]:` 后换行再接目的地的跨行形态（opener 悬空行拼后续至多两行复判，
 *    坐标报 opener 行）。
 * ② 点名（2026-10-10 新增）：条目名引用——「本地工程台账」字样、「台账」后紧跟 『「"" 引号——与按
 *    `BACKLOG_` 样式命名的条目文件名。裸「台账」泛指散文（如「台账 §二-4 注」）不拦：内容自足的
 *    历史批注，避免大面积触碰快照。
 * 全仓扫描（git ls-files：docs/backlog 自身被 gitignore，天然不在其列；core.quotePath=false 与
 * fixture-hashes 同因——中文路径不被转义才能读文件）；--files=a.md,b.md 供测试注入（argv 注入先例
 * 同 fixture-hashes 的 --manifest）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

/** markdown 行内链接目的地：`](docs/backlog/x.md)`、`](../backlog/…)` 等相对形态全覆盖 */
const INLINE_TARGET = /\]\(([^)]*)\)/g;
/**
 * reference-style 定义行的 URL 段（2026-10-09 台账 P2尾巴①）：`[x]: ../backlog/y.md` 不含 `](`，
 * 行内模式抓不到它。只认行首定义形态（CommonMark 允许至多 3 空格缩进，\s* 覆盖）；URL 取首个非空白词。
 */
const REF_TARGET = /^\s*\[[^\]]*\]:\s*(\S+)/;

/**
 * 条目点名形态（2026-10-10 改判）：逐行判，不走链接解析——点名不依赖 markdown 链接语法。
 * 三种触发：`本地工程台账` 整词；`台账` 后紧跟条目名引号（『「“”" 弯直引号都认）；`_BACKLOG_`
 * 文件名样式。裸「台账」泛指散文（「台账 §二-4 注」「台账各条注记」）不命中。
 */
const MENTION = /本地工程台账|台账[『「“”"]|_BACKLOG_/;

/**
 * 单个链接目的地判违规：原文含 backlog/ 直接抓；否则 URL 解码后重判——`backlog%2F` 解码落成
 * `backlog/`（同上 ①）。**只解码目的地、不整行解码**（2026-10-09 CR P1）：整行解码时同行任何
 * 一处非法 %（如「完成度 100%」）会让 decodeURIComponent 抛 URIError，把本行已含的有效编码链接
 * 一起放掉。目的地自身解码失败时退一档按编码字面量抓（大小写都认）。
 */
function targetIsDead(dest) {
  if (dest.includes("backlog/")) return true;
  try {
    return decodeURIComponent(dest).includes("backlog/");
  } catch {
    return /backlog%2f/i.test(dest);
  }
}

/** 逐行判定（不走跨行全文匹配）：行号天然正确。抽出本行全部链接目的地逐个判 */
function lineIsDeadLink(line) {
  const targets = [...line.matchAll(INLINE_TARGET)].map((m) => m[1]);
  const ref = REF_TARGET.exec(line);
  if (ref) targets.push(ref[1]);
  return targets.some(targetIsDead);
}

/**
 * 跨行形态的行首线索（2026-10-09 CR P2-1）：CommonMark 允许 `](` 后与 reference 定义 `]:` 后
 * 至多一个换行再接目的地（目的地与 `)` 之间同理）。逐行判定抓不到这种合法换行——行内形态
 * 旧版大正则的 [^)]* 能跨行，逐行化后丢了这个面。只对 opener 悬空的行做拼接复判，普通行零成本。
 */
const OPEN_INLINE = /\]\([ \t]*$/;
const OPEN_REF = /^\s*\[[^\]]*\]:[ \t]*$/;

function check() {
  const files = listMarkdown();
  const bad = [];
  for (const rel of files) {
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (MENTION.test(line)) {
        bad.push(`${rel}:${i + 1}`);
        return;
      }
      if (lineIsDeadLink(line)) {
        bad.push(`${rel}:${i + 1}`);
        return;
      }
      // 跨行复判：opener 悬空时把后续至多两行拼进来，用同一套目的地判据（编码形照常 decode），
      // 坐标仍报 opener 所在行。拼两行是为了覆盖 `](` 换行 `目的地` 换行 `)` 的三行合法形态。
      if (!OPEN_INLINE.test(line) && !OPEN_REF.test(line)) return;
      for (let extra = 1; extra <= 2 && i + extra < lines.length; extra++) {
        if (lineIsDeadLink(lines.slice(i, i + extra + 1).join("\n"))) {
          bad.push(`${rel}:${i + 1}`);
          return;
        }
      }
    });
  }
  if (bad.length) {
    console.error(`文档引用守卫：仓内 .md 引用了本地待办目录的内容（链接或条目点名）：\n  - ${bad.join("\n  - ")}`);
    console.error(
      "AGENTS.md §3：主仓受控 .md 不得引用本地待办目录的内容——链接、条目名引用、条目文件名都不写；需要提及时只描述事件本身。",
    );
    process.exit(1);
  }
  console.log(`文档引用守卫：${files.length} 个受控 .md 无指向 docs/backlog/ 的链接与条目点名 ✓`);
}

check();
