/**
 * 度量钩子契约（裁定 13 的 M2.5 侧义务）：预算账本处每次响应记一条元数据，
 * sink 抛异常绝不影响读取（PRD §2.3.6「功能依赖 vs 旁路观察」）。
 * 2026-10-06 缺陷 2b 起 sink 按 Runtime 实例持有：本文件全部显式传 configPath（缺陷 2 隔离）。
 */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSection } from "../../src/router.js";
import { noopMetricsSink, type MetricsSink, type RequestMetric } from "../../src/metrics.js";
import { Runtime } from "../../src/runtime.js";
import { outlineEntries } from "../../tools/csv.js";

const STRUCTURED = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));
/** 不存在的配置文件路径：用例绝不能读开发者本人的 ~/.smartread/config.json */
const ABSENT_CONFIG = fileURLToPath(new URL("../.tmp/metrics/absent-config.json", import.meta.url));

const capture = (): { sink: MetricsSink; rows: RequestMetric[] } => {
  const rows: RequestMetric[] = [];
  return { sink: { record: (m) => rows.push(m) }, rows };
};

const rtWith = (sink: MetricsSink): Runtime => new Runtime({ configPath: ABSENT_CONFIG, metricsSink: sink });

describe("metrics 钩子", () => {
  it("outline / section 各记一条：工具名、响应 token、缓存命中、截断位", async () => {
    const { sink, rows } = capture();
    const rt = rtWith(sink);
    const opened = await handleOutline({ path: STRUCTURED }, rt);
    // 裁定 24 之后定位凭据是目录那一行；这里仍走行号那一条（单定位凭据写法之一），doc_version 是必填的版本戳
    const entries = outlineEntries((opened.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure);
    const rs = await handleSection(
      {
        section_line: entries[0].line_range[0],
        doc_version: opened.doc_version!,
        path: STRUCTURED,
      },
      rt,
    );

    expect(rows.map((r) => r.tool)).toEqual(["smart_read_outline", "smart_read_section"]);
    expect(rows[0].doc_version).toBe(opened.doc_version);
    expect(rows[0].response_bytes).toBe(opened.payload_bytes);
    expect(rows[0].truncated).toBe(false);
    expect(rs.doc_version).toBe(opened.doc_version);
    expect(rows[1].doc_version).toBe(rs.doc_version);
    expect(rows[1].truncated).toBe(false);
    // 第二次装载同版本文件命中解析缓存
    expect(rows[1].cache_hit).toBe(true);
  });

  it("默认 sink 为空操作：未接入遥测时读取行为不变", async () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    expect(rt.metricsSink).toBe(noopMetricsSink);
    const before = await handleOutline({ path: STRUCTURED }, rt);
    const after = await handleOutline({ path: STRUCTURED }, rt);
    expect(after.structure_level).toBe(before.structure_level);
  });

  it("section 附加 unverified notice 后仍只记一条，且字节数对上最终交付", async () => {
    const { sink, rows } = capture();
    const rt = rtWith(sink);
    const opened = await handleOutline({ path: STRUCTURED }, rt);
    rows.length = 0;
    const section = await handleSection({ path: STRUCTURED, section_line: 1, doc_version: "unverified" }, rt);
    expect(section.error).toBeUndefined();
    expect(rows).toHaveLength(1);
    expect(rows[0].tool).toBe("smart_read_section");
    expect(rows[0].response_bytes).toBe(section.payload_bytes);
    expect(opened.doc_version).toBe(section.doc_version);
  });

  it("sink 抛异常被吞掉，不影响读取", async () => {
    const rt = rtWith({
      record() {
        throw new Error("磁盘写失败");
      },
    });
    const opened = await handleOutline({ path: STRUCTURED }, rt);
    expect(opened.structure_level).toBe("full");
  });

  it("缺陷 2b 守门：遥测按实例隔离——关态实例的请求不进开态实例的 sink，也拆不掉它", async () => {
    // 旧实现是模块级单例只装不拆：第二个实例配置关遥测，请求仍落进第一个实例装的 sink
    // （2026-10-06 复现：关态实例的 outline 在 A 的 sink 里留了 1 条记录）
    const a = capture();
    const rtOn = rtWith(a.sink);
    const rtOff = new Runtime({ configPath: ABSENT_CONFIG }); // 无配置文件 ⇒ 遥测关

    await handleOutline({ path: STRUCTURED }, rtOff);
    expect(a.rows).toHaveLength(0); // 关闭时行为完全不变：一条都不记

    await handleOutline({ path: STRUCTURED }, rtOn);
    expect(a.rows).toHaveLength(1); // 开态实例照常记自己的——没被关态实例拆掉
    expect(a.rows[0].tool).toBe("smart_read_outline");
  });
});
