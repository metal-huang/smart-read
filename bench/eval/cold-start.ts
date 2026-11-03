#!/usr/bin/env tsx
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { coversAll, deliveredRange, parseCases, type EvalCase, type LineRange } from "./core.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OUT_DIR = fileURLToPath(new URL("../out/", import.meta.url));
const DEFAULT_CASES = fileURLToPath(new URL("./cases.json", import.meta.url));
const ALLOWED_TOOLS = [
  "mcp__smart-read__smart_read_outline",
  "mcp__smart-read__smart_read_section",
  "mcp__smart-read__smart_read_search",
] as const;

interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  resultText?: string;
  isError?: boolean;
  envelope?: {
    error?: string;
    payload?: unknown;
  };
  evidenceHit?: boolean;
}

interface TraceSummary {
  mcpConnected: boolean;
  resultSuccess: boolean;
  calls: Array<{
    index: number;
    name: string;
    args: unknown;
    protocolError: boolean;
    businessError: boolean;
    evidenceHit: boolean;
  }>;
  firstCallLegal: boolean;
  firstSectionHit: boolean | null;
  firstEvidenceCall: number | null;
  finalAnswer: string;
}

export interface ColdStartSummary extends TraceSummary {
  case_id: string;
  question: string;
  referenceAnswer: string;
  exitCode: number | null;
  timedOut: boolean;
  chainUsable: boolean;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (typeof item !== "object" || item === null) return "";
      const record = item as Record<string, unknown>;
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .join("\n");
}

function payloadOf(call: ToolCall): { line_range: LineRange; content: string } | null {
  const payload = call.envelope?.payload;
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const range = record.line_range;
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    !Number.isInteger(range[0]) ||
    !Number.isInteger(range[1]) ||
    typeof record.content !== "string"
  ) {
    return null;
  }
  return { line_range: [Number(range[0]), Number(range[1])], content: record.content };
}

export function buildColdStartPrompt(testCase: EvalCase, absolutePath: string): string {
  const prompt = `文档路径：${absolutePath}\n问题：${testCase.question}\n请给出准确、简洁的答案。`;
  assertColdStartPrompt(prompt, absolutePath, testCase.question);
  return prompt;
}

export function assertColdStartPrompt(prompt: string, absolutePath: string, question: string): void {
  if (!prompt.includes(absolutePath) || !prompt.includes(question)) throw new Error("cold-start prompt is incomplete");
  const boilerplate = prompt.replace(absolutePath, "").replace(question, "");
  const forbidden = [
    /smart[ _-]?read/i,
    /smart_read_/i,
    /\boutline\b/i,
    /\bsearch\b/i,
    /\bsection\b/i,
    /先取目录/,
    /阅读策略/,
  ];
  if (forbidden.some((pattern) => pattern.test(boilerplate))) throw new Error("cold-start prompt leaks tool guidance");
}

function isSmartReadInit(record: Record<string, unknown>): boolean {
  if (record.type !== "system" || record.subtype !== "init" || !Array.isArray(record.mcp_servers)) return false;
  return record.mcp_servers.some((server) => {
    if (typeof server !== "object" || server === null) return false;
    const value = server as Record<string, unknown>;
    return value.name === "smart-read" && value.status === "connected";
  });
}

function addToolUses(record: Record<string, unknown>, calls: ToolCall[], byId: Map<string, ToolCall>): void {
  const content = (record.message as Record<string, unknown> | undefined)?.content;
  if (record.type !== "assistant" || !Array.isArray(content)) return;
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const value = part as Record<string, unknown>;
    if (value.type !== "tool_use" || typeof value.id !== "string" || typeof value.name !== "string") continue;
    const call: ToolCall = { id: value.id, name: value.name, args: value.input };
    calls.push(call);
    byId.set(call.id, call);
  }
}

function parseEnvelope(text: string): ToolCall["envelope"] | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const envelope = parsed as Record<string, unknown>;
    if (!["full", "paragraphs", "none"].includes(String(envelope.structure_level)) || !("payload" in envelope)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function applyToolResult(value: Record<string, unknown>, byId: Map<string, ToolCall>): void {
  if (value.type !== "tool_result" || typeof value.tool_use_id !== "string") return;
  const call = byId.get(value.tool_use_id);
  if (!call) return;
  call.resultText = textFromContent(value.content);
  call.isError = value.is_error === true || call.resultText.includes("-32602");
  call.envelope = parseEnvelope(call.resultText);
}

function applyToolResults(record: Record<string, unknown>, byId: Map<string, ToolCall>): void {
  const content = (record.message as Record<string, unknown> | undefined)?.content;
  if (record.type !== "user" || !Array.isArray(content)) return;
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    applyToolResult(part as Record<string, unknown>, byId);
  }
}

function scoreEvidence(calls: ToolCall[], testCase?: EvalCase): void {
  if (!testCase) return;
  for (const call of calls) {
    if (call.name !== "mcp__smart-read__smart_read_section") continue;
    const payload = payloadOf(call);
    if (!payload || call.envelope?.error) continue;
    call.evidenceHit = coversAll(deliveredRange(payload.content, payload.line_range[0]), testCase.evidence);
  }
}

function legalFirstCall(call?: ToolCall): boolean {
  return (
    call !== undefined &&
    (ALLOWED_TOOLS as readonly string[]).includes(call.name) &&
    call.resultText !== undefined &&
    call.isError !== true &&
    call.envelope !== undefined &&
    call.envelope.error === undefined
  );
}

function protocolError(call: ToolCall): boolean {
  return call.resultText === undefined || call.isError === true || call.envelope === undefined;
}

export function parseColdStartTrace(streamJsonl: string, testCase?: EvalCase): TraceSummary {
  const records = streamJsonl
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (records.length === 0) throw new Error("cold-start trace is empty");
  let mcpConnected = false;
  let resultSuccess = false;
  let finalAnswer = "";
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  for (const record of records) {
    mcpConnected ||= isSmartReadInit(record);
    addToolUses(record, calls, byId);
    applyToolResults(record, byId);
    if (record.type === "result") {
      resultSuccess ||= record.subtype === "success" && record.is_error !== true;
      if (typeof record.result === "string") finalAnswer = record.result;
    }
  }
  scoreEvidence(calls, testCase);
  const firstSection = calls.find((call) => call.name === "mcp__smart-read__smart_read_section");
  const firstEvidence = calls.find((call) => call.evidenceHit === true);
  return {
    mcpConnected,
    resultSuccess,
    calls: calls.map((call, index) => ({
      index: index + 1,
      name: call.name,
      args: call.args,
      protocolError: protocolError(call),
      businessError: call.envelope?.error !== undefined,
      evidenceHit: call.evidenceHit === true,
    })),
    firstCallLegal: legalFirstCall(calls[0]),
    firstSectionHit: firstSection ? firstSection.evidenceHit === true : null,
    firstEvidenceCall: firstEvidence ? calls.indexOf(firstEvidence) + 1 : null,
    finalAnswer,
  };
}

function usableTrace(summary: TraceSummary, exitCode: number | null, timedOut: boolean): boolean {
  return (
    exitCode === 0 &&
    !timedOut &&
    summary.resultSuccess &&
    summary.mcpConnected &&
    summary.calls.length > 0 &&
    summary.calls.every((call) => !call.protocolError)
  );
}

export function assertUsableTrace(summary: TraceSummary, exitCode: number | null, timedOut: boolean): void {
  if (!usableTrace(summary, exitCode, timedOut)) {
    throw new Error("cold-start run did not complete a real MCP tool-call chain");
  }
}

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function claudeExecutable(): string {
  const explicit = arg("claude");
  if (explicit) return resolve(explicit);
  if (process.platform !== "win32") return "claude";
  const shim = (process.env.PATH ?? "")
    .split(";")
    .map((directory) => join(directory, "claude.cmd"))
    .find((candidate) => existsSync(candidate));
  if (!shim) throw new Error("claude.cmd was not found on PATH; pass --claude=<native executable path>");
  const native = join(dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (!existsSync(native)) throw new Error("claude.exe was not found; pass --claude=<native executable path>");
  return native;
}

interface RunCaseOptions {
  corpusRoot: string;
  runDir: string;
  timeoutMs: number;
  maxBudgetUsd: string;
}

async function runCase(testCase: EvalCase, options: RunCaseOptions): Promise<ColdStartSummary> {
  const { corpusRoot, runDir, timeoutMs, maxBudgetUsd } = options;
  const caseDir = join(runDir, testCase.id);
  const workDir = mkdtempSync(join(tmpdir(), "smart-read-cold-start-"));
  const pluginDir = join(workDir, "plugins");
  const homeDir = join(caseDir, "server-home");
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const absolutePath = resolve(corpusRoot, testCase.path);
  const prompt = buildColdStartPrompt(testCase, absolutePath);
  const configPath = join(caseDir, "mcp.json");
  const config = {
    mcpServers: {
      "smart-read": {
        command: process.execPath,
        args: [join(ROOT, "dist", "index.js")],
        env: { HOME: homeDir, USERPROFILE: homeDir },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  const streamPath = join(caseDir, "stream.jsonl");
  const stderrPath = join(caseDir, "stderr.log");
  const debugPath = join(caseDir, "debug.log");
  const stdout = createWriteStream(streamPath);
  const stderr = createWriteStream(stderrPath);
  const args = [
    "-p",
    prompt,
    "--bare",
    "--disable-slash-commands",
    "--plugin-dir",
    pluginDir,
    "--mcp-config",
    configPath,
    "--strict-mcp-config",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--tools",
    "",
    "--allowedTools",
    ALLOWED_TOOLS.join(","),
    "--permission-mode",
    "bypassPermissions",
    "--max-budget-usd",
    maxBudgetUsd,
    "--debug-file",
    debugPath,
  ];
  const child = spawn(claudeExecutable(), args, {
    cwd: workDir,
    env: process.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const exitCode = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveExit(code));
  }).finally(() => clearTimeout(timer));
  stdout.end();
  stderr.end();
  await Promise.all([finished(stdout), finished(stderr)]);
  const stream = readFileSync(streamPath, "utf8");
  const trace = parseColdStartTrace(stream, testCase);
  const summary: ColdStartSummary = {
    ...trace,
    case_id: testCase.id,
    question: testCase.question,
    referenceAnswer: testCase.answer,
    exitCode,
    timedOut,
    chainUsable: usableTrace(trace, exitCode, timedOut),
  };
  writeFileSync(join(caseDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(join(caseDir, "prompt.txt"), prompt, "utf8");
  rmSync(workDir, { recursive: true, force: true });
  return summary;
}

async function main(): Promise<void> {
  const corpusRoot = arg("corpus-root");
  if (!corpusRoot) throw new Error("usage: npm run bench:cold-start -- --corpus-root=<path> [--case=<id>]");
  execFileSync(process.execPath, [join(ROOT, "esbuild.config.mjs")], { cwd: ROOT, stdio: "inherit" });
  const allCases = parseCases(JSON.parse(readFileSync(arg("cases") ?? DEFAULT_CASES, "utf8")) as unknown);
  const only = arg("case");
  const cases = only ? allCases.filter((testCase) => testCase.id === only) : allCases;
  if (cases.length === 0) throw new Error(`unknown case: ${only}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = join(OUT_DIR, `cold-start-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const timeoutMs = Number(arg("timeout-ms") ?? 180_000);
  const maxBudgetUsd = arg("max-budget-usd") ?? "1.00";
  const summaries: ColdStartSummary[] = [];
  for (const testCase of cases) {
    console.log(`running: ${testCase.id}`);
    // eslint-disable-next-line no-await-in-loop -- each real-model run has its own budget and log directory; attempts stay ordered and isolated.
    summaries.push(await runCase(testCase, { corpusRoot: resolve(corpusRoot), runDir, timeoutMs, maxBudgetUsd }));
  }
  const report = join(runDir, "summary.json");
  writeFileSync(
    report,
    `${JSON.stringify({ created_at: new Date().toISOString(), cases: summaries }, null, 2)}\n`,
    "utf8",
  );
  console.log(`report: ${report}`);
  if (summaries.some((summary) => !summary.chainUsable)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
