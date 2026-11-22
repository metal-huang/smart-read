import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertByteAccounting,
  atomicWindow,
  coversAll,
  deliveredRange,
  makeAccounting,
  makeExchange,
  parseCases,
  selectOutlineEntry,
  validateCaseSource,
  type EvalCase,
  type EvalResult,
} from "../../bench/eval/core.js";
import { evaluateCases, outlineSourceText } from "../../bench/eval/run.js";
import {
  assertColdStartPrompt,
  assertUsableTrace,
  buildColdStartPrompt,
  parseColdStartTrace,
} from "../../bench/eval/cold-start.js";
import type { OutlineEntry } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/answer-eval/", import.meta.url));

function testCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    id: "one",
    path: "doc.md",
    question: "question",
    query_terms: ["needle"],
    answer: "answer",
    target_section: { line: 2, heading: "## Right" },
    evidence: [{ line: 3, snippet: "needle" }],
    ...overrides,
  };
}

function outlineEntry(overrides: Partial<OutlineEntry> = {}): OutlineEntry {
  return {
    section_id: "",
    title: "## Right",
    level: 2,
    line_range: [2, 3],
    size_bytes: 20,
    summary_preview: "",
    preview_line: 0,
    children_count: 0,
    title_ordinal: 1,
    tags: [],
    ...overrides,
  };
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("answer eval case validation", () => {
  it("rejects paths outside the corpus and duplicate ids", () => {
    expect(() => parseCases([testCase({ path: "../outside.md" })])).toThrow(/relative/);
    expect(() => parseCases([testCase(), testCase()])).toThrow(/unique/);
  });

  it("fails when the target heading or evidence drifts", () => {
    const source = "# Top\n## Right\nneedle evidence\n";
    expect(() => validateCaseSource(testCase(), source, [2, 3])).not.toThrow();
    expect(() => validateCaseSource(testCase({ evidence: [{ line: 3, snippet: "missing" }] }), source, [2, 3])).toThrow(
      /evidence drifted/,
    );
    expect(() =>
      validateCaseSource(testCase({ target_section: { line: 2, heading: "## Wrong" } }), source, [2, 3]),
    ).toThrow(/target heading drifted/);
    expect(() => validateCaseSource(testCase(), source, [3, 3])).toThrow(/absent/);
  });

  it("keeps selection independent of truth and uses first-line evidence only when visible", () => {
    const entries = [outlineEntry(), outlineEntry({ title: "## Other", line_range: [4, 5] })];
    const truth = testCase({ target_section: { line: 4, heading: "## Other" } });
    const before = selectOutlineEntry(entries, ["needle"]);
    truth.target_section.line = 999;
    expect(selectOutlineEntry(entries, ["needle"])).toBe(before);
    expect(before).toBeNull();
    entries[0].summary_preview = "needle in the first paragraph";
    expect(selectOutlineEntry(entries, ["needle"])?.line_range).toEqual([2, 3]);
  });

  it("separates section selection from evidence coverage", () => {
    const selected = atomicWindow(100, 50);
    expect(selected).toEqual([30, 70]);
    expect(coversAll([40, 60], [{ line: 50 }])).toBe(true);
    expect(coversAll(selected, [{ line: 50 }, { line: 71 }])).toBe(false);
    const delivered = deliveredRange("heading\nfirst paragraph\n", 10);
    expect(delivered).toEqual([10, 11]);
    expect(coversAll(delivered, [{ line: 12 }])).toBe(false);
  });
});

describe("answer eval byte accounting", () => {
  it("rejects a report with missing request bytes", () => {
    const exchange = makeExchange("read-full-file", { path: "doc.md" }, { content: "full text" }, "full text");
    const result: EvalResult = {
      case_id: "one",
      path: "doc.md",
      strategy: "full",
      first_line: false,
      rounds: 1,
      section_hit: true,
      evidence_hit: true,
      selected_line_range: [1, 1],
      delivered_line_ranges: [[1, 1]],
      exchanges: [exchange],
      bytes: makeAccounting({ path: "doc.md", question: "question" }, [exchange]),
    };
    expect(result.bytes.request_bytes).toBeGreaterThan(0);
    expect(result.bytes.response_bytes).toBeGreaterThan(0);
    expect(result.bytes.delivered_bytes).toBeGreaterThan(0);
    expect(() => assertByteAccounting(result)).not.toThrow();
    result.bytes.request_bytes = 0;
    expect(() => assertByteAccounting(result)).toThrow(/do not reconcile/);
  });
});

describe("answer eval MCP strategies", () => {
  it("uses first-line navigation when enabled and search fallback when disabled", async () => {
    const source = [
      "# Guide",
      "intro",
      "## Wrong",
      "wrong wrong wrong wrong wrong wrong",
      "## Right",
      "specialneedle evidence alpha alpha alpha alpha beta beta beta beta gamma gamma gamma delta delta delta epsilon zeta",
      `filler ${"x".repeat(3_000)}`,
      "fallbackneedle later evidence",
    ].join("\n");
    writeFileSync(join(TMP, "doc.md"), source, "utf8");
    const test: EvalCase = testCase({
      query_terms: ["specialneedle"],
      target_section: { line: 5, heading: "## Right" },
      evidence: [{ line: 6, snippet: "specialneedle evidence" }],
    });
    const results = await evaluateCases([test], TMP);
    expect(results).toHaveLength(6);
    expect(results.every((result) => result.evidence_hit)).toBe(true);
    expect(
      results.filter((result) => result.strategy === "full").every((result) => result.bytes.response_bytes > 0),
    ).toBe(true);
    const off = results.find((result) => result.strategy === "smartread" && !result.first_line)!;
    const on = results.find((result) => result.strategy === "smartread" && result.first_line)!;
    expect(off.exchanges.some((exchange) => exchange.operation === "smart_read_search")).toBe(true);
    expect(on.exchanges.some((exchange) => exchange.operation === "smart_read_search")).toBe(false);
    expect(off.section_hit).toBe(true);
    expect(on.section_hit).toBe(true);
    expect(off.bytes.smartread_total_bytes).toBeGreaterThan(off.bytes.common_total_bytes);
    await expect(evaluateCases([test], join(TMP, "missing"))).rejects.toThrow();
    await expect(evaluateCases([{ ...test, evidence: [{ line: 6, snippet: "drifted" }] }], TMP)).rejects.toThrow(
      /evidence drifted/,
    );
    await expect(evaluateCases([{ ...test, query_terms: ["no-such-term"] }], TMP)).rejects.toThrow(/atomic search/);
  }, 30_000);
});

describe("outline delivered text", () => {
  it("counts frontmatter raw text in addition to the outline", () => {
    expect(
      outlineSourceText({
        frontmatter: { raw: "title: test" },
        structure: {
          outline: "## A {1-2 0 10}",
          truncated: false,
          next_outline_from_line: null,
          presentation: { encoding: "markdown" },
        },
      }),
    ).toBe("title: test\n## A {1-2 0 10}");
    expect(
      outlineSourceText({
        structure: {
          outline: "## A {1-2 0 10}",
          truncated: false,
          next_outline_from_line: null,
          presentation: { encoding: "markdown" },
        },
      }),
    ).toBe("## A {1-2 0 10}");
  });
});

describe("cold-start trace validation", () => {
  it("builds an unbiased prompt containing only the document and question", () => {
    const test = testCase();
    const prompt = buildColdStartPrompt(test, "D:/corpus/doc.md");
    expect(prompt).toContain(test.question);
    expect(prompt).not.toMatch(/smart_read|outline|search|section/i);
    expect(() => assertColdStartPrompt(`${prompt}\nsmart_read_outline first`, "D:/corpus/doc.md", "question")).toThrow(
      /leaks/,
    );
  });

  it("parses real-shaped MCP events and scores evidence without judging the final answer", () => {
    const outlineEnvelope = {
      doc_version: "v1",
      structure_level: "full",
      payload_bytes: 50,
      payload: { structure: {} },
    };
    const sectionEnvelope = {
      doc_version: "v1",
      structure_level: "full",
      payload_bytes: 100,
      payload: { line_range: [2, 3], content: "## Right\nneedle evidence" },
    };
    const records = [
      { type: "system", subtype: "init", mcp_servers: [{ name: "smart-read", status: "connected" }] },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "a", name: "mcp__smart-read__smart_read_outline", input: { path: "doc.md" } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "a", content: JSON.stringify(outlineEnvelope) }],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "b",
              name: "mcp__smart-read__smart_read_section",
              input: { path: "doc.md", section_line: 2, doc_version: "v1" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "b", content: JSON.stringify(sectionEnvelope) }],
        },
      },
      { type: "result", subtype: "success", is_error: false, result: "a semantic answer requiring human review" },
    ];
    const summary = parseColdStartTrace(records.map((record) => JSON.stringify(record)).join("\n"), testCase());
    expect(summary.mcpConnected).toBe(true);
    expect(summary.resultSuccess).toBe(true);
    expect(summary.firstCallLegal).toBe(true);
    expect(summary.firstSectionHit).toBe(true);
    expect(summary.firstEvidenceCall).toBe(2);
    expect(summary.finalAnswer).toBe("a semantic answer requiring human review");
    expect(() => assertUsableTrace(summary, 0, false)).not.toThrow();
    expect(() => assertUsableTrace(summary, 1, false)).toThrow(/did not complete/);
  });
});

describe("cold-start failure classification", () => {
  it("rejects budget failure, missing results, and malformed tool payloads", () => {
    const init = { type: "system", subtype: "init", mcp_servers: [{ name: "smart-read", status: "connected" }] };
    const call = {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "a", name: "mcp__smart-read__smart_read_outline", input: { path: "doc.md" } },
        ],
      },
    };
    const budgetFailure = parseColdStartTrace(
      [
        JSON.stringify(init),
        JSON.stringify(call),
        JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, result: "budget exceeded" }),
      ].join("\n"),
      testCase(),
    );
    expect(budgetFailure.firstCallLegal).toBe(false);
    expect(budgetFailure.resultSuccess).toBe(false);
    expect(budgetFailure.calls[0].protocolError).toBe(true);
    expect(() => assertUsableTrace(budgetFailure, 0, false)).toThrow(/did not complete/);

    const malformed = parseColdStartTrace(
      [
        JSON.stringify(init),
        JSON.stringify(call),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "a", content: "not json" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }),
      ].join("\n"),
      testCase(),
    );
    expect(malformed.firstCallLegal).toBe(false);
    expect(malformed.calls[0].protocolError).toBe(true);
    expect(() => assertUsableTrace(malformed, 0, false)).toThrow(/did not complete/);
  });

  it("keeps business failure separate from protocol failure", () => {
    const businessEnvelope = { structure_level: "none", payload_bytes: 50, payload: null, error: "file not found" };
    const records = [
      { type: "system", subtype: "init", mcp_servers: [{ name: "smart-read", status: "connected" }] },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "a", name: "mcp__smart-read__smart_read_outline", input: { path: "missing.md" } },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "a", content: JSON.stringify(businessEnvelope) }] },
      },
      { type: "result", subtype: "success", is_error: false, result: "not found" },
    ];
    const summary = parseColdStartTrace(records.map((record) => JSON.stringify(record)).join("\n"), testCase());
    expect(summary.calls[0].protocolError).toBe(false);
    expect(summary.calls[0].businessError).toBe(true);
    expect(summary.firstCallLegal).toBe(false);
    expect(() => assertUsableTrace(summary, 0, false)).not.toThrow();
  });

  it("rejects missing, malformed, disconnected, or call-free traces", () => {
    expect(() => parseColdStartTrace("")).toThrow(/empty/);
    expect(() => parseColdStartTrace("not json")).toThrow();
    const init = JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] });
    const summary = parseColdStartTrace(init, testCase());
    expect(summary.firstCallLegal).toBe(false);
    expect(() => assertUsableTrace(summary, 0, false)).toThrow(/did not complete/);
  });
});
