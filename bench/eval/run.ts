#!/usr/bin/env tsx
/* eslint-disable no-await-in-loop -- sequential calls carry continuation cursors and keep reports deterministic. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { outlineEntries } from "../../tools/csv.js";
import {
  assertByteAccounting,
  atomicSearch,
  atomicWindow,
  coversAll,
  deliveredRange,
  makeAccounting,
  makeExchange,
  parseCases,
  selectOutlineEntry,
  summarize,
  validateCaseSource,
  type EvalCase,
  type EvalResult,
  type ExchangeBytes,
  type LineRange,
} from "./core.js";

interface OutlinePayload {
  frontmatter?: { raw?: string };
  structure: {
    outline: string;
    truncated: boolean;
    next_outline_from_line: number | null;
    presentation: { encoding: string };
  };
}

export function outlineSourceText(payload: OutlinePayload): string {
  return [payload.frontmatter?.raw, payload.structure.outline]
    .filter((part) => part !== undefined && part !== "")
    .join("\n");
}

interface SectionPayload {
  line_range: LineRange;
  content: string;
}

interface SearchPayload {
  results: string;
  total_hits: number;
}

interface PreparedDocument {
  path: string;
  source: string;
  lines: string[];
  targetRange: LineRange;
}

interface Connection {
  client: Client;
  close: () => Promise<void>;
}

const OUT_DIR = fileURLToPath(new URL("../out/", import.meta.url));
const DEFAULT_CASES = fileURLToPath(new URL("./cases.json", import.meta.url));

async function connect(configPath: string): Promise<Connection> {
  const server = createSmartReadServer(new Runtime({ configPath }));
  const client = new Client({ name: "answer-eval", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callTool(client: Client, name: ToolName, args: Record<string, unknown>) {
  const request = { name, arguments: args };
  const response = await client.callTool(request);
  const text = (response.content as Array<{ type: string; text: string }>).find((item) => item.type === "text")?.text;
  if (text === undefined) throw new Error(`${name}: MCP response has no text payload`);
  const envelope = JSON.parse(text) as Envelope;
  if (envelope.error) throw new Error(`${name}: ${envelope.error}`);
  return { request, response, envelope };
}

async function outlineWindows(
  client: Client,
  path: string,
): Promise<{ entries: OutlineEntry[]; exchanges: ExchangeBytes[]; docVersion: string }> {
  const entries: OutlineEntry[] = [];
  const exchanges: ExchangeBytes[] = [];
  let fromLine: number | undefined;
  let docVersion: string | undefined;
  for (let windows = 1; windows <= 500; windows++) {
    const args = {
      path,
      ...(fromLine === undefined ? {} : { outline_from_line: fromLine, doc_version: docVersion }),
    };
    const { request, response, envelope } = await callTool(client, "smart_read_outline", args);
    const payload = envelope.payload as OutlinePayload;
    exchanges.push(makeExchange("smart_read_outline", request, response, outlineSourceText(payload)));
    entries.push(...outlineEntries(payload.structure));
    docVersion = envelope.doc_version;
    if (!payload.structure.truncated) {
      if (!docVersion) throw new Error("outline returned no doc_version");
      return { entries, exchanges, docVersion };
    }
    const next = payload.structure.next_outline_from_line;
    if (next === null) throw new Error("outline is truncated without a continuation line");
    fromLine = next;
  }
  throw new Error("outline pagination did not converge");
}

async function prepareDocument(testCase: EvalCase, corpusRoot: string, configPath: string): Promise<PreparedDocument> {
  const path = resolve(corpusRoot, testCase.path);
  const source = readFileSync(path, "utf8");
  const connection = await connect(configPath);
  try {
    const { entries } = await outlineWindows(connection.client, path);
    const target = entries.find((entry) => entry.line_range[0] === testCase.target_section.line);
    if (!target) throw new Error(`${testCase.id}: target section is absent from the outline`);
    validateCaseSource(testCase, source, target.line_range);
    return { path, source, lines: source.split("\n"), targetRange: target.line_range };
  } finally {
    await connection.close();
  }
}

function evaluateFull(testCase: EvalCase, document: PreparedDocument, firstLine: boolean): EvalResult {
  const fullRange: LineRange = [1, document.lines.length];
  const request = { operation: "read-full-file", path: document.path };
  const response = { line_range: fullRange, content: document.source };
  const exchange = makeExchange("read-full-file", request, response, document.source);
  const result: EvalResult = {
    case_id: testCase.id,
    path: testCase.path,
    strategy: "full",
    first_line: firstLine,
    rounds: 1,
    section_hit: testCase.target_section.line >= 1 && testCase.target_section.line <= document.lines.length,
    evidence_hit: coversAll(fullRange, testCase.evidence),
    selected_line_range: fullRange,
    delivered_line_ranges: [fullRange],
    exchanges: [exchange],
    bytes: makeAccounting({ path: document.path, question: testCase.question }, [exchange]),
  };
  assertByteAccounting(result);
  return result;
}

function evaluateAtomic(testCase: EvalCase, document: PreparedDocument, firstLine: boolean): EvalResult {
  const lines = document.lines;
  const searchRequest = { operation: "line-search", path: document.path, query_terms: testCase.query_terms };
  const hits = atomicSearch(lines, testCase.query_terms);
  const best = hits[0];
  if (!best) throw new Error(`${testCase.id}: atomic search found no line`);
  const searchResponse = { hits };
  const window = atomicWindow(lines.length, best.line);
  const content = lines.slice(window[0] - 1, window[1]).join("\n");
  const readRequest = { operation: "read-line-window", path: document.path, line_range: window };
  const readResponse = { line_range: window, content };
  const exchanges = [
    makeExchange("line-search", searchRequest, searchResponse, hits.map((hit) => hit.text).join("\n")),
    makeExchange("read-line-window", readRequest, readResponse, content),
  ];
  const selected: LineRange = [best.line, best.line];
  const result: EvalResult = {
    case_id: testCase.id,
    path: testCase.path,
    strategy: "atomic",
    first_line: firstLine,
    rounds: 2,
    section_hit: coversAll(document.targetRange, [{ line: best.line }]),
    evidence_hit: coversAll(window, testCase.evidence),
    selected_line_range: selected,
    delivered_line_ranges: [window],
    exchanges,
    bytes: makeAccounting({ path: document.path, question: testCase.question }, exchanges),
  };
  assertByteAccounting(result);
  return result;
}

async function evaluateSmartRead(
  testCase: EvalCase,
  document: PreparedDocument,
  configPath: string,
  firstLine: boolean,
): Promise<EvalResult> {
  const connection = await connect(configPath);
  try {
    const client = connection.client;
    const toolsRequest = { method: "tools/list", params: {} };
    const toolsResponse = await client.listTools();
    const toolsExchange = makeExchange("tools/list", toolsRequest, toolsResponse);
    const instructions = client.getInstructions() ?? "";
    const outline = await outlineWindows(client, document.path);
    const exchanges = [...outline.exchanges];
    const selected = selectOutlineEntry(outline.entries, testCase.query_terms);
    let selectedLine = selected?.line_range[0];
    if (selectedLine === undefined) {
      const { request, response, envelope } = await callTool(client, "smart_read_search", {
        path: document.path,
        query: testCase.query_terms.join(" "),
      });
      const payload = envelope.payload as SearchPayload;
      exchanges.push(makeExchange("smart_read_search", request, response, payload.results));
      const firstHit = /^(?<line>\d+) (?:exact|partial|fuzzy): /m.exec(payload.results)?.groups;
      if (!firstHit) throw new Error(`${testCase.id}: SmartRead search found no line`);
      selectedLine = Number(firstHit.line);
    }
    const { request, response, envelope } = await callTool(client, "smart_read_section", {
      path: document.path,
      section_line: selectedLine,
      doc_version: outline.docVersion,
    });
    const payload = envelope.payload as SectionPayload;
    exchanges.push(makeExchange("smart_read_section", request, response, payload.content));
    const delivered = deliveredRange(payload.content, payload.line_range[0]);
    const result: EvalResult = {
      case_id: testCase.id,
      path: testCase.path,
      strategy: "smartread",
      first_line: firstLine,
      rounds: exchanges.length,
      section_hit: payload.line_range[0] === document.targetRange[0],
      evidence_hit: coversAll(delivered, testCase.evidence),
      selected_line_range: payload.line_range,
      delivered_line_ranges: [delivered],
      exchanges,
      bytes: makeAccounting({ path: document.path, question: testCase.question }, exchanges, {
        toolsListBytes: toolsExchange.request_bytes + toolsExchange.response_bytes,
        instructions,
      }),
    };
    assertByteAccounting(result);
    return result;
  } finally {
    await connection.close();
  }
}

export async function evaluateCases(cases: EvalCase[], corpusRoot: string): Promise<EvalResult[]> {
  const temp = mkdtempSync(join(tmpdir(), "smart-read-answer-eval-"));
  const offConfig = join(temp, "off.json");
  const onConfig = join(temp, "on.json");
  writeFileSync(offConfig, JSON.stringify({ outlineFirstLineEnabled: false }), "utf8");
  writeFileSync(onConfig, JSON.stringify({ outlineFirstLineEnabled: true }), "utf8");
  const results: EvalResult[] = [];
  try {
    for (const testCase of cases) {
      const document = await prepareDocument(testCase, corpusRoot, offConfig);
      for (const firstLine of [false, true]) {
        results.push(evaluateFull(testCase, document, firstLine));
        results.push(evaluateAtomic(testCase, document, firstLine));
        results.push(await evaluateSmartRead(testCase, document, firstLine ? onConfig : offConfig, firstLine));
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return results;
}

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<void> {
  const corpusRoot = arg("corpus-root");
  if (!corpusRoot) throw new Error("usage: npm run bench:eval -- --corpus-root=<path>");
  const casesPath = resolve(arg("cases") ?? DEFAULT_CASES);
  const cases = parseCases(JSON.parse(readFileSync(casesPath, "utf8")) as unknown);
  const results = await evaluateCases(cases, resolve(corpusRoot));
  const summary = summarize(results);
  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const report = join(OUT_DIR, `answer-eval-${stamp}.json`);
  writeFileSync(
    report,
    `${JSON.stringify({ created_at: new Date().toISOString(), corpus_root: resolve(corpusRoot), summary, results }, null, 2)}\n`,
    "utf8",
  );
  console.table(
    summary.map((row) => ({
      group: row.group,
      cases: row.cases,
      common_bytes: row.common_total_bytes,
      smartread_bytes: row.smartread_total_bytes ?? "—",
      avg_rounds: row.average_rounds.toFixed(2),
      section_hit: `${(row.section_hit_rate * 100).toFixed(1)}%`,
      evidence_hit: `${(row.evidence_hit_rate * 100).toFixed(1)}%`,
    })),
  );
  console.log(`report: ${report}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
