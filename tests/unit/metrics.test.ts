/**
 * 度量钩子契约（裁定 13 的 M2.5 侧义务）：预算账本处每次响应记一条元数据，
 * sink 抛异常绝不影响读取（PRD §2.3.6「功能依赖 vs 旁路观察」）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSection } from "../../src/router.js";
import { setMetricsSink, type RequestMetric } from "../../src/metrics.js";
import { SessionManager } from "../../src/session/sessionManager.js";
import { outlineEntries } from "../helpers/csv.js";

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
    const sessions = new SessionManager();
    const opened = await handleOutline({ path: STRUCTURED }, sessions);
    // 裁定 24 之后把手是目录那一行；这里仍走行号腿（单把手写法之一），document_id 只是可选对账字段
    const entries = outlineEntries((opened.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure);
    const rs = await handleSection(
      {
        line: entries[0].line_range[0],
        document_id: opened.document_id!,
        path: STRUCTURED,
        session_id: opened.session_id,
      },
      sessions,
    );

    expect(rows.map((r) => r.tool)).toEqual(["smart_read_outline", "smart_read_section"]);
    expect(rows[0].session_id).toBe(opened.session_id);
    expect(rows[0].document_id).toBe(opened.document_id);
    expect(rows[0].response_tokens).toBe(opened.token_estimate);
    expect(rows[0].truncated).toBe(false);
    expect(rs.document_id).toBe(opened.document_id);
    expect(rows[1].document_id).toBe(rs.document_id);
    expect(rows[1].truncated).toBe(false);
    // 第二次装载同版本文件命中解析缓存
    expect(rows[1].cache_hit).toBe(true);
  });

  it("默认 sink 为空操作：未接入遥测时读取行为不变", async () => {
    const sessions = new SessionManager();
    const before = await handleOutline({ path: STRUCTURED }, sessions);
    const after = await handleOutline({ path: STRUCTURED, session_id: before.session_id }, sessions);
    expect(after.mode).toBe(before.mode);
  });

  it("sink 抛异常被吞掉，不影响读取", async () => {
    setMetricsSink({
      record() {
        throw new Error("磁盘写失败");
      },
    });
    const sessions = new SessionManager();
    const opened = await handleOutline({ path: STRUCTURED }, sessions);
    expect(opened.mode).toBe("structured");
  });
});
