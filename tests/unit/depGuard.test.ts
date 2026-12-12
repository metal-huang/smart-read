/**
 * 依赖方向守卫单一事实源测试（Class 1）：
 * 1) 真实 src/ 通过 dependency-cruiser 检查；
 * 2) 负向验证：orchestrate 反向引 cli、util/pipeline 反向引 orchestrate、以及未登记新目录均会被规则命中；
 * 3) eslint.config.mjs 不再重复维护 no-restricted-imports，防止双真源漂移。
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);

interface DepRule {
  name: string;
  from: { path?: string; pathNot?: string };
  to: { path?: string; pathNot?: string; circular?: boolean };
}

const config = require(join(ROOT, ".dependency-cruiser.cjs")) as { forbidden: DepRule[] };

function matchesEdge(rule: DepRule, fromPath: string, toPath: string): boolean {
  if (rule.to.circular) return false;
  if (rule.from.path && !new RegExp(rule.from.path).test(fromPath)) return false;
  if (rule.from.pathNot && new RegExp(rule.from.pathNot).test(fromPath)) return false;
  if (rule.to.path && !new RegExp(rule.to.path).test(toPath)) return false;
  if (rule.to.pathNot && new RegExp(rule.to.pathNot).test(toPath)) return false;
  return true;
}

function triggeredRules(fromPath: string, toPath: string): string[] {
  return config.forbidden.filter((r) => matchesEdge(r, fromPath, toPath)).map((r) => r.name);
}

describe("依赖方向守卫单一事实源（.dependency-cruiser.cjs）", () => {
  it("eslint.config.mjs 不重复定义 no-restricted-imports", () => {
    const eslintSrc = readFileSync(join(ROOT, "eslint.config.mjs"), "utf8");
    expect(eslintSrc).not.toContain('"no-restricted-imports"');
  });

  it("真实 src/ 通过 depcruise", { timeout: 20000 }, () => {
    const bin = join(ROOT, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs");
    const out = execFileSync(process.execPath, [bin, "src"], { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
    expect(out).toContain("no dependency violations found");
  });

  it("负向证明：orchestrate 反向依赖 cli 被拦截", () => {
    expect(triggeredRules("src/orchestrate/docLoad.ts", "src/cli/args.ts")).toContain("business-no-cli");
  });

  it("负向证明：util / pipeline / search 反向依赖 orchestrate 被拦截", () => {
    expect(triggeredRules("src/util/text/codePoints.ts", "src/orchestrate/docLoad.ts")).toContain("util-no-business");
    expect(triggeredRules("src/pipeline/sectionReader.ts", "src/orchestrate/docLoad.ts")).toContain(
      "leaf-layers-no-orchestrate",
    );
    expect(triggeredRules("src/search/bm25.ts", "src/orchestrate/docLoad.ts")).toContain("leaf-layers-no-orchestrate");
  });

  it("负向证明：未登记的新 src 子目录会被 no-unclassified-src-dir 拦截", () => {
    expect(triggeredRules("src/router.ts", "src/newlayer/helper.ts")).toContain("no-unclassified-src-dir");
    expect(triggeredRules("src/router.ts", "src/orchestrate/docLoad.ts")).not.toContain("no-unclassified-src-dir");
  });

  it("负向证明：三工具编排（outline/section/search）彼此互相依赖会被拦截", () => {
    expect(triggeredRules("src/orchestrate/outline.ts", "src/orchestrate/section.ts")).toContain(
      "orchestrate-sibling-isolation",
    );
    expect(triggeredRules("src/orchestrate/search.ts", "src/orchestrate/outline.ts")).toContain(
      "orchestrate-sibling-isolation",
    );
    expect(triggeredRules("src/orchestrate/outline.ts", "src/orchestrate/docLoad.ts")).not.toContain(
      "orchestrate-sibling-isolation",
    );
  });
});
