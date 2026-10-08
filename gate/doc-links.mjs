/**
 * 文档引用守卫（2026-10-07）：仓内 .md 不写指向本地草稿目录 `docs/backlog/` 的链接。
 * 判据：受版本控制的 .md 里出现 `](…backlog/…)` 形态链接即判红。引用其中的条目只写条目名，
 * 例如「本地工程台账『条目名』」（AGENTS.md §3）。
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

/** markdown 链接目的含 backlog/ 即违规：`](docs/backlog/x.md)`、`](../backlog/…)` 等相对形态全覆盖 */
const DEAD_LINK = /\]\([^)]*backlog\//g;

function check() {
  const files = listMarkdown();
  const bad = [];
  for (const rel of files) {
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    for (const m of text.matchAll(DEAD_LINK)) {
      const line = text.slice(0, m.index).split("\n").length;
      bad.push(`${rel}:${line}`);
    }
  }
  if (bad.length) {
    console.error(`文档引用守卫：仓内 .md 出现指向 docs/backlog/ 的链接：\n  - ${bad.join("\n  - ")}`);
    console.error("AGENTS.md §3：引用本地草稿台账的条目只写条目名，例如「本地工程台账『条目名』」，不写路径与链接。");
    process.exit(1);
  }
  console.log(`文档引用守卫：${files.length} 个受控 .md 无指向 docs/backlog/ 的链接 ✓`);
}

check();
