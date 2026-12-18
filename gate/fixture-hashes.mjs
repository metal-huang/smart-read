/**
 * 测试 fixture 哈希钉死（2026-10-06，门禁假绿面 §一-1 双动作之二）。
 * tests/fixtures/*.md 被测试真读（tests/integration/m2-actions.test.ts、tests/smoke/handshake.test.ts、
 * tests/unit/metrics.test.ts 等），改一个 fixture 就是改测试前提——但它是 .md，曾顺着 G16 的
 * 后缀判据走文档快速通道、跳过全量测试。docsOnly 判据已改成路径来源（见 check.mjs），本脚本守另一半：
 * fixture 内容变了但哈希清单没同笔更新 ⇒ 硬拦。
 * 合法更新流程：改 fixture → `pnpm run fixtures:rehash`（本脚本 --write）→ 清单与 fixture 同笔提交。
 * 默认档为比对模式；枚举走 git ls-files（只钉受版本控制的 fixture，.tmp 一类生成物不在其列）。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** --manifest=<path> 供测试注入错哈希/缺失清单（同 deps-allowlist 的 argv 注入先例）；缺省用仓内清单 */
const MANIFEST =
  process.argv.find((a) => a.startsWith("--manifest="))?.slice("--manifest=".length) ??
  join(ROOT, "gate/fixture-hashes.json");
const ALGORITHM = "sha256";
const TODAY = new Date().toISOString().slice(0, 10);

/** 受版本控制的 fixture 清单。core.quotePath=false 与 check.mjs listStaged 同因：中文路径不被转义才能读文件 */
function listFixtures() {
  const out = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "tests/fixtures/*.md"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const files = out.split("\n").filter(Boolean);
  const quoted = files.filter((f) => f.startsWith('"'));
  if (quoted.length) {
    console.error(
      `fixture 哈希：git ls-files 输出了转义路径（quotePath 未生效？），拒绝继续：\n  - ${quoted.join("\n  - ")}`,
    );
    process.exit(1);
  }
  return files;
}

/**
 * 哈希前把 CRLF 归一成 LF（2026-10-06 实测踩坑）：本机 core.autocrlf=true 且 .gitattributes 未覆盖
 * *.md，`git checkout` 会把 fixture 写成 CRLF——对 git 本身这是"没改"（入库 blob 恒为 LF），
 * 哈希若不归一就会对同一份内容报假拦截。归一后与 git 的语义一致。
 */
const hashFile = (rel) =>
  createHash(ALGORITHM)
    .update(readFileSync(join(ROOT, rel)).toString("utf8").replace(/\r\n/g, "\n"))
    .digest("hex");

function writeManifest() {
  const files = listFixtures();
  const manifest = {
    algorithm: ALGORITHM,
    generated: TODAY,
    update_flow:
      "合法更新流程：改 fixture → npm run fixtures:rehash → 清单与 fixture 同笔提交。只改 fixture 不更新清单会被本检查硬拦；清单是 .json，天然不进 G16 文档快速通道。",
    files: Object.fromEntries(files.map((f) => [f, hashFile(f)])),
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`fixture 哈希清单已重建：${files.length} 个文件（${ALGORITHM}，${TODAY}）`);
}

function check() {
  if (!existsSync(MANIFEST)) {
    console.error(`fixture 哈希：缺清单 gate/fixture-hashes.json。首跑请执行：pnpm run fixtures:rehash`);
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  if (manifest.algorithm !== ALGORITHM) {
    console.error(
      `fixture 哈希：清单算法 ${manifest.algorithm} 与本脚本 ${ALGORITHM} 不符——请 pnpm run fixtures:rehash 重建`,
    );
    process.exit(1);
  }
  const onDisk = new Map(listFixtures().map((f) => [f, hashFile(f)]));
  const inManifest = new Map(Object.entries(manifest.files ?? {}));
  const bad = [];
  for (const [f, h] of onDisk) {
    if (!inManifest.has(f)) bad.push(`${f}：新增 fixture 未登记`);
    else if (inManifest.get(f) !== h) bad.push(`${f}：内容已变但清单未同笔更新`);
  }
  for (const f of inManifest.keys()) {
    if (!onDisk.has(f)) bad.push(`${f}：清单在册但文件已删——请 rehash 同步`);
  }
  if (bad.length) {
    console.error(`fixture 哈希检查失败：\n  - ${bad.join("\n  - ")}`);
    console.error("合法更新流程：改 fixture → pnpm run fixtures:rehash → 清单与 fixture 同笔提交。");
    process.exit(1);
  }
  console.log(`fixture 哈希：${onDisk.size} 个测试样本全部与清单一致 ✓`);
}

process.argv.includes("--write") ? writeManifest() : check();
