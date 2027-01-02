import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ANALYZE = join(ROOT, "bench", "analyze-metrics.ts");
const temporaryHomes: string[] = [];

afterEach(() => {
  for (const home of temporaryHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const runAnalyze = (home: string) => {
  try {
    const out = execFileSync(process.execPath, ["--import", "tsx", ANALYZE], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "pipe",
      timeout: 30_000,
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
};

describe("analyze-metrics 当前字节口径", () => {
  it("只含 structure_level/response_bytes 的 JSONL 也得平均字节与 outline 字节比", { timeout: 45_000 }, () => {
    const home = mkdtempSync(join(tmpdir(), "smart-read-analyze-metrics-"));
    temporaryHomes.push(home);
    const metricsDir = join(home, ".smartread", "metrics");
    mkdirSync(metricsDir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(metricsDir, "current.jsonl"),
      `${JSON.stringify({
        ts: now,
        tool: "smart_read_outline",
        structure_level: "full",
        response_bytes: 350,
        truncated: false,
        cache_hit: true,
        size_bytes: 700,
      })}\n${JSON.stringify({
        ts: now,
        tool: "smart_read_section",
        structure_level: "full",
        response_bytes: 250,
        truncated: false,
        cache_hit: false,
      })}\n`,
      "utf8",
    );

    const result = runAnalyze(home);
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("平均每响应字节：300");
    expect(result.out).toContain("响应/全文比（outline）：0.500");
    expect(result.out).not.toContain("NaN");
  });
});
