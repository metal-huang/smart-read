/**
 * 发包表面契约门禁：校验 package.json 关键元数据、包根目录唯一英文 README.md，
 * 并通过真实 `npm pack --ignore-scripts` + `tar -tzf` 检查 tarball 内容。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SECONDARY_README_RE = /^readme\..+\.(md|markdown|txt)$/i;
const errors = [];

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const authorName = typeof pkg.author === "string" ? pkg.author.trim() : String(pkg.author?.name ?? "").trim();
if (!authorName || authorName === "METAL-H") errors.push("package.json: author 须为公开作者名（如 metal-huang）");
if (typeof pkg.homepage !== "string" || !/^https:\/\//.test(pkg.homepage))
  errors.push("package.json: 缺 https:// homepage");
const bugsUrl = typeof pkg.bugs === "string" ? pkg.bugs : pkg.bugs?.url;
if (typeof bugsUrl !== "string" || !/^https:\/\//.test(bugsUrl)) errors.push("package.json: 缺 https:// bugs.url");
if (!pkg.repository?.url) errors.push("package.json: 缺 repository.url");
if (!pkg.license) errors.push("package.json: 缺 license");

const rootFiles = readdirSync(ROOT, { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name);
if (!rootFiles.includes("README.md")) errors.push("根目录缺英文 README.md");
if (!rootFiles.includes("LICENSE")) errors.push("根目录缺 LICENSE");
const diskSecondary = rootFiles.filter((f) => SECONDARY_README_RE.test(f));
if (diskSecondary.length) errors.push(`根目录禁止存在多语种 README（${diskSecondary.join(", ")}），请移至 docs/`);
for (const entry of ["dist/cli.js", "dist/index.js"]) {
  if (!existsSync(join(ROOT, entry))) errors.push(`缺少构建产物 ${entry}（请先运行 npm run build）`);
}
const chunksDir = join(ROOT, "dist", "chunks");
const diskChunks = existsSync(chunksDir)
  ? readdirSync(chunksDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".js"))
      .map((e) => `dist/chunks/${e.name}`)
      .sort()
  : [];
if (diskChunks.length === 0) {
  errors.push("缺少代码分片产物 dist/chunks/*.js（请先运行 npm run build）");
}

const tmpRel = `.tmp-check-pack-${process.pid}`;
const tmpAbs = join(ROOT, tmpRel);
mkdirSync(tmpAbs, { recursive: true });
try {
  const packRes = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", tmpRel], {
    cwd: ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (packRes.status !== 0) {
    errors.push(`npm pack 失败: ${(packRes.stderr || packRes.stdout || "").trim()}`);
  } else {
    const tgzName = readdirSync(tmpAbs).find((f) => f.endsWith(".tgz"));
    if (!tgzName) {
      errors.push("npm pack 未生成 .tgz 文件");
    } else {
      const tarOut = execFileSync("tar", ["-tzf", `${tmpRel}/${tgzName}`], { cwd: ROOT, encoding: "utf8" });
      const entries = tarOut
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/^package\//, ""))
        .filter(Boolean);
      const entrySet = new Set(entries);
      for (const req of ["package.json", "README.md", "LICENSE", "dist/cli.js", "dist/index.js", ...diskChunks]) {
        if (!entrySet.has(req)) errors.push(`tarball 缺少必需条目: ${req}`);
      }
      const tarChunks = entries.filter((p) => /^dist\/chunks\/[^/]+\.js$/.test(p));
      if (diskChunks.length > 0 && tarChunks.length !== diskChunks.length) {
        errors.push(`tarball 分片数量异常：预期 ${diskChunks.length} 个 dist/chunks/*.js，实际 ${tarChunks.length} 个`);
      }
      const tarSecondary = entries.filter((p) => !p.includes("/") && SECONDARY_README_RE.test(p));
      if (tarSecondary.length) errors.push(`tarball 含多语种 README: ${tarSecondary.join(", ")}`);
      if (!errors.length) {
        console.log(`check:pack ok (${pkg.name}@${pkg.version}, ${entries.length} tarball entries)`);
      }
    }
  }
} finally {
  rmSync(tmpAbs, { recursive: true, force: true, maxRetries: 3 });
}

if (errors.length) {
  console.error(`\ncheck:pack 失败（${errors.length} 项）：`);
  for (const err of errors) console.error(`  ✗ ${err}`);
  process.exit(1);
}
