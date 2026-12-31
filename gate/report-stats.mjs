/**
 * 仓库规模与豁免统计生成器（Class 5：替代文档与审查报告里的人工手数，杜绝手抄数字失真）。
 * 用法：
 *   node gate/report-stats.mjs         # 打印带 HEAD 与工作区状态的 Markdown 摘要
 *   node gate/report-stats.mjs --json  # 打印机器可读 JSON
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const JSON_MODE = process.argv.includes("--json");
const CODE_EXTS = new Set([".ts", ".mjs", ".cjs", ".js", ".md"]);
const BUCKETS = ["src", "tests", "bench", "gate", "tools", "docs"];
// 拼接字样，避免豁免审计脚本把本文件里的正则误判为禁用指令
const DISABLE_RE = new RegExp(`eslint-${"disable"}(?:-next-line|-line)?\\s+([^\\s*]+)`, "g");

function git(args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
}

function collectStats() {
  const head = git(["rev-parse", "--short", "HEAD"]);
  const dirty = git(["status", "--porcelain"]).length > 0;
  const tracked = git(["ls-files"]).split("\n").filter(Boolean);
  const deleted = new Set(git(["ls-files", "--deleted"]).split("\n").filter(Boolean));

  const dirs = Object.fromEntries(BUCKETS.map((b) => [b, { files: 0, lines: 0 }]));
  const srcDisables = {};

  for (const rel of tracked) {
    if (deleted.has(rel)) continue;
    const bucket = rel.split("/")[0];
    if (!dirs[bucket] || !CODE_EXTS.has(extname(rel))) continue;
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    const lineCount = text.length === 0 ? 0 : text.split("\n").length;
    dirs[bucket].files += 1;
    dirs[bucket].lines += lineCount;

    if (bucket === "src" && rel.endsWith(".ts")) {
      for (const m of text.matchAll(DISABLE_RE)) {
        const rule = m[1].replace(/,$/, "");
        srcDisables[rule] = (srcDisables[rule] ?? 0) + 1;
      }
    }
  }

  return {
    head,
    worktree: dirty ? "dirty" : "clean",
    generated_at: new Date().toISOString(),
    dirs,
    src_eslint_disables: srcDisables,
  };
}

const stats = collectStats();
if (JSON_MODE) {
  console.log(JSON.stringify(stats, null, 2));
} else {
  console.log(`# Repo Stats (${stats.head}, ${stats.worktree}, ${stats.generated_at})`);
  console.log("");
  console.log("| 目录 | 文件数 | 行数 |");
  console.log("| :--- | ---: | ---: |");
  for (const [name, info] of Object.entries(stats.dirs)) {
    console.log(`| \`${name}/\` | ${info.files} | ${info.lines} |`);
  }
  const disables = Object.entries(stats.src_eslint_disables);
  console.log("");
  console.log(
    disables.length === 0
      ? "src/ eslint-disable: 0"
      : `src/ eslint-disable: ${disables.map(([k, v]) => `${k}=${v}`).join(", ")}`,
  );
}
