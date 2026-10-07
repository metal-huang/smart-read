/**
 * 遥测落盘 sink 测试（裁定 13）：JSONL 追加写、目录自动创建、字段完整。
 * 2026-10-06 缺陷 2/2b 配套：sink 归属 Runtime 按实例装；补 R4/G15 承诺的守门用例
 * （DESIGN 门禁体系 §5：断言写出的记录只含元数据字段、不得出现正文类内容）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFileSink } from "../../src/telemetry.js";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { Runtime } from "../../src/runtime.js";
import { noopMetricsSink, type RequestMetric } from "../../src/metrics.js";

const TMP = resolve(fileURLToPath(new URL("../.tmp/telemetry/", import.meta.url)));
const FIXTURE = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));

const SAMPLE: RequestMetric = {
  tool: "smart_read_outline",
  doc_version: "doc-test",
  structure_level: "full",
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
    expect(parsed.doc_version).toBe("doc-test");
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

/** 裁定 13 允许的字段全清单（含落盘器自加的 ts）——守门用例的判定基准 */
const METADATA_KEYS = [
  "ts",
  "tool",
  "doc_version",
  "structure_level",
  "response_tokens",
  "truncated",
  "cache_hit",
  "path",
  "size_bytes",
  "continue_cursor",
  "parse_ms",
  "presentation",
  "score",
];

describe("遥测链路（缺陷 2/2b 修复后的实例归属，2026-10-06）", () => {
  /** 配置文件开遥测 + metricsDir 指向临时目录：绝不碰真实家目录 */
  const telemetryOn = (name: string): { rt: Runtime; dir: string } => {
    const dir = join(TMP, name);
    mkdirSync(dir, { recursive: true });
    const conf = join(TMP, `${name}.json`);
    writeFileSync(conf, JSON.stringify({ telemetry: { enabled: true } }), "utf8");
    return { rt: new Runtime({ configPath: conf, metricsDir: dir }), dir };
  };

  it("配置开遥测 ⇒ Runtime 装落盘 sink 到 metricsDir；默认关 ⇒ 空操作（缺陷 2 隔离面的正态）", async () => {
    const { rt, dir } = telemetryOn("configured");
    await handleOutline({ path: FIXTURE }, rt);
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const rows = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect((JSON.parse(rows[0]!) as Record<string, unknown>).tool).toBe("smart_read_outline");

    const off = new Runtime({ configPath: join(TMP, "absent-config.json") });
    expect(off.metricsSink).toBe(noopMetricsSink);
  });

  it("守门（DESIGN 门禁 R4/G15 承诺的用例）：三工具真实请求写出的记录只含元数据白名单字段，正文与查询词一个字都不进日志", async () => {
    const { rt, dir } = telemetryOn("whitelist");
    // 三工具各跑一次，覆盖全部遥测出口（2026-10-06 对抗复审 P1：此前只有 outline 两次，
    // section/search 零调用——把 search 的 presentation 改成记查询词原文都能全绿，守门形同虚设）
    const env = await handleOutline({ path: FIXTURE }, rt);
    expect(env.doc_version).toBeTruthy();
    await handleSection({ path: FIXTURE, section_line: 1, doc_version: env.doc_version! }, rt);
    // 探针查询词从 fixture 正文里现抄一句——正面撞裁定 13 的形态（查询词常是正文里抄出的）
    const probeLine = readFileSync(FIXTURE, "utf8")
      .split("\n")
      .find((l) => l.trim().length > 8 && !l.startsWith("#"))!
      .trim();
    const probe = probeLine.slice(0, 20);
    const query = Array.from(probeLine).slice(0, 6).join("");
    await handleSearch({ path: FIXTURE, query }, rt);

    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    const lines = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n");
    // 三工具各留一条，一个出口都不少
    expect(lines.map((l) => (JSON.parse(l) as Record<string, unknown>).tool)).toEqual([
      "smart_read_outline",
      "smart_read_section",
      "smart_read_search",
    ]);
    for (const line of lines) {
      for (const key of Object.keys(JSON.parse(line) as Record<string, unknown>)) {
        expect(METADATA_KEYS, `日志出现白名单外字段 ${key}（新增字段先回裁定 13 对表）`).toContain(key);
      }
    }
    // 内容探针：正文切片与查询词原文都不得出现在任何一行日志里（路径是合法元数据，不查）。
    // 探针现读现切，与文档写了什么无关；query 命中与否不重要——记不记它在 sink 出口。
    expect(probe.length).toBeGreaterThan(0); // sanity：探针非空，"没探到"不算"没泄漏"
    expect(query.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(probe);
      expect(line).not.toContain(query);
    }
  });
});
