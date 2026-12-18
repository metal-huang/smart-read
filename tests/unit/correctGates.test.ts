/**
 * Class 5（自动化统计替代手数）与 Class 6（CI 门禁一致性）测试。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

interface RepoStats {
  head: string;
  worktree: "clean" | "dirty";
  generated_at: string;
  dirs: Record<string, { files: number; lines: number }>;
  src_eslint_disables: Record<string, number>;
}

describe("gate/report-stats.mjs（机器产出精确规模统计，替代人工手数）", () => {
  it("输出合法 JSON，包含 HEAD、各目录精确计数且 no-regex-markdown 豁免为 0", { timeout: 20000 }, () => {
    const out = execFileSync(process.execPath, [join(ROOT, "gate/report-stats.mjs"), "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const stats = JSON.parse(out) as RepoStats;
    expect(stats.head).toMatch(/^[0-9a-f]{7,}$/);
    expect(stats.dirs.src.files).toBeGreaterThan(20);
    expect(stats.dirs.tests.files).toBeGreaterThan(20);
    expect(stats.src_eslint_disables["smart-read/no-regex-markdown"]).toBeUndefined();
  });
});

describe("CI 工作流与本地门禁命令一致（Class 6）", () => {
  const ciPath = join(ROOT, ".github/workflows/ci.yml");

  it(".github/workflows/ci.yml 存在并执行与本地一致的门禁链", () => {
    expect(existsSync(ciPath), "缺少 .github/workflows/ci.yml").toBe(true);
    const yml = readFileSync(ciPath, "utf8");
    expect(yml).toContain("pnpm run build");
    expect(yml).toContain("pnpm run bench:gen");
    expect(yml).toContain("pnpm run check");
    expect(yml).toContain("pnpm exec knip");
    // dependency-cruiser@18 要求 Node >=22，矩阵不得包含会被其直接拒绝的 Node 20
    expect(yml).not.toMatch(/node-version:\s*\[[^\]]*\b20\b/);
  });
});
