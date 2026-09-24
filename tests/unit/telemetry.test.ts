/**
 * 遥测落盘 sink 测试（裁定 13）：JSONL 追加写、目录自动创建、字段完整。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFileSink } from "../../src/telemetry.js";
import type { RequestMetric } from "../../src/metrics.js";

const TMP = resolve(fileURLToPath(new URL("../.tmp/telemetry/", import.meta.url)));

const SAMPLE: RequestMetric = {
  tool: "smart_read_outline",
  session_id: "sess-test",
  document_id: "doc-test",
  mode: "structured",
  response_tokens: 350,
  truncated: false,
  cache_hit: false,
  path: "/tmp/doc.md",
  size_bytes: 1024,
  parse_ms: 12.5,
  presentation: "tree/markdown",
  score: 0.85,
};

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("createFileSink", () => {
  it("写入后能读出合法 JSONL，字段完整", () => {
    const dir = join(TMP, "basic");
    const sink = createFileSink(dir);
    sink.record(SAMPLE);
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const rows = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    const parsed = JSON.parse(rows[0]!) as Record<string, unknown>;
    expect(parsed.tool).toBe("smart_read_outline");
    expect(parsed.session_id).toBe("sess-test");
    expect(parsed.response_tokens).toBe(350);
    expect(parsed.path).toBe("/tmp/doc.md");
    expect(parsed.size_bytes).toBe(1024);
    expect(parsed.parse_ms).toBe(12.5);
    expect(parsed.presentation).toBe("tree/markdown");
    expect(parsed.score).toBe(0.85);
    expect(parsed.ts).toBeTypeOf("number");
  });

  it("目录不存在时自动创建", () => {
    const dir = join(TMP, "deep", "nested", "dir");
    const sink = createFileSink(dir);
    sink.record(SAMPLE);
    expect(existsSync(dir)).toBe(true);
  });

  it("连续写入追加而非覆盖", () => {
    const dir = join(TMP, "append");
    const sink = createFileSink(dir);
    sink.record(SAMPLE);
    sink.record({ ...SAMPLE, tool: "smart_read_section" });
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    const rows = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n");
    expect(rows).toHaveLength(2);
    expect((JSON.parse(rows[1]!) as Record<string, unknown>).tool).toBe("smart_read_section");
  });

  it("文件名格式是 YYYYMMDD.jsonl", () => {
    const dir = join(TMP, "format");
    const sink = createFileSink(dir);
    sink.record(SAMPLE);
    const files = readdirSync(dir);
    expect(files[0]).toMatch(/^\d{8}\.jsonl$/);
  });
});
