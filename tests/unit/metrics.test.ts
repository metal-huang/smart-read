/**
 * 度量钩子契约（裁定 13 的 M2.5 侧义务）：预算账本处每次响应记一条元数据，
 * sink 抛异常绝不影响读取（PRD §2.3.6「功能依赖 vs 旁路观察」）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSection } from "../../src/router.js";
import { setMetricsSink, type RequestMetric } from "../../src/metrics.js";
import { Runtime } from "../../src/runtime.js";
import { outlineEntries } from "../../tools/csv.js";

const STRUCTURED = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));
const NOOP = { record: () => {} };

function capture(): RequestMetric[] {
  const rows: RequestMetric[] = [];
  setMetricsSink({ record: (m) => rows.push(m) });
  return rows;
}

afterEach(() => setMetricsSink(NOOP));

describe("metrics 钩子", () => {
  it("outline / section 各记一条：工具名、响应 token、缓存命中、截断位", async () => {
    const rows = capture();
    const rt = new Runtime();
    const opened = await handleOutline({ path: STRUCTURED }, rt);
    // 裁定 24 之后把手是目录那一行；这里仍走行号腿（单把手写法之一），doc_version 是必填的版本戳
    const entries = outlineEntries((opened.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure);
    const rs = await handleSection(
      {
        line: entries[0].line_range[0],
        doc_version: opened.doc_version!,
        path: STRUCTURED,
      },
      rt,
    );

    expect(rows.map((r) => r.tool)).toEqual(["smart_read_outline", "smart_read_section"]);
    expect(rows[0].doc_version).toBe(opened.doc_version);
    expect(rows[0].response_tokens).toBe(opened.token_estimate);
    expect(rows[0].truncated).toBe(false);
    expect(rs.doc_version).toBe(opened.doc_version);
    expect(rows[1].doc_version).toBe(rs.doc_version);
    expect(rows[1].truncated).toBe(false);
    // 第二次装载同版本文件命中解析缓存
    expect(rows[1].cache_hit).toBe(true);
  });

  it("默认 sink 为空操作：未接入遥测时读取行为不变", async () => {
    const rt = new Runtime();
    const before = await handleOutline({ path: STRUCTURED }, rt);
    const after = await handleOutline({ path: STRUCTURED }, rt);
    expect(after.mode).toBe(before.mode);
  });

  it("sink 抛异常被吞掉，不影响读取", async () => {
    setMetricsSink({
      record() {
        throw new Error("磁盘写失败");
      },
    });
    const rt = new Runtime();
    const opened = await handleOutline({ path: STRUCTURED }, rt);
    expect(opened.mode).toBe("structured");
  });
});
