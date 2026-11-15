/**
 * smart_read_search 大小写敏感开关（2026-11-16，DESIGN 20261115）端到端验收。
 *
 * 覆盖：默认/显式 false 与今天逐字节一致；case_sensitive=true 只命中大小写完全一致的行；
 * 多词沿用 exact/partial；开启时零命中不走 fuzzy（不返回拼写变体、也不谎称试过）；
 * CJK 两模式结果一致；argsSchema 严格布尔（字符串 "true" 走 -32602）；search 仍不收 doc_version。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";

/** 独占子目录：afterAll 整棵删 TMP，不能连带清走平级套件的临时目录 */
const TMP = fileURLToPath(new URL("../.tmp/search-case-sensitive/", import.meta.url));
const CASE_DOC = `${TMP}case.md`;
const MULTI_DOC = `${TMP}multi.md`;
const SPELL_DOC = `${TMP}spell.md`;
const CJK_DOC = `${TMP}cjk.md`;

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

interface SearchPayload {
  query: string;
  total_hits: number;
  shown_hits: number;
  truncated: boolean;
  results: string;
}

const searchPayload = (e: Envelope): SearchPayload => e.payload as SearchPayload;
const search = (client: Client, query: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_search", { query, ...extra });

/** 命中行 `行号 方式: 原文` */
const HIT_ROW = /^(\d+) (exact|partial|fuzzy): (.*)$/;
const hitRows = (results: string) =>
  results
    .split("\n")
    .map((l) => HIT_ROW.exec(l))
    .filter((m): m is RegExpExecArray => m !== null);
const hitLines = (results: string) => hitRows(results).map((m) => Number(m[1]));

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 行号：1 标题 / 2 Install / 3 install / 4 INSTALL
  writeFileSync(
    CASE_DOC,
    ["# Case Doc", "Install the package.", "install the package.", "INSTALL the package."].join("\n"),
    "utf8",
  );
  // 行号：1 标题 / 2 Alpha+beta / 3 只 Alpha / 4 只 beta
  writeFileSync(MULTI_DOC, ["# Multi", "Alpha beta here.", "Alpha only here.", "beta only here."].join("\n"), "utf8");
  writeFileSync(SPELL_DOC, ["# Spelling", "npm install here."].join("\n"), "utf8");
  writeFileSync(CJK_DOC, ["# 安装指南", "运行命令安装依赖。"].join("\n"), "utf8");
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("默认模式行为不变（case_sensitive 缺省或 false）", () => {
  it("缺省与显式 false 的 results 逐字节一致，且沿用原有不区分大小写命中", async () => {
    const { client } = await setup();
    const omitted = searchPayload(await search(client, "Install", { path: CASE_DOC }));
    const explicitFalse = searchPayload(await search(client, "Install", { path: CASE_DOC, case_sensitive: false }));
    expect(omitted.results).toBe(explicitFalse.results);
    expect(omitted.total_hits).toBe(explicitFalse.total_hits);
    // 不区分大小写：2/3/4 三个大小写变体全命中
    expect(hitLines(omitted.results).sort((a, b) => a - b)).toEqual([2, 3, 4]);
  });
});

describe("case_sensitive=true：只命中大小写完全一致的行", () => {
  it("大小写不一致的行不命中，一致的行命中", async () => {
    const { client } = await setup();
    // "Install" 只命中第 2 行；第 3 行 install、第 4 行 INSTALL 都不命中
    expect(
      hitLines(searchPayload(await search(client, "Install", { path: CASE_DOC, case_sensitive: true })).results),
    ).toEqual([2]);
    expect(
      hitLines(searchPayload(await search(client, "install", { path: CASE_DOC, case_sensitive: true })).results),
    ).toEqual([3]);
    expect(
      hitLines(searchPayload(await search(client, "INSTALL", { path: CASE_DOC, case_sensitive: true })).results),
    ).toEqual([4]);
  });
});

describe("多词沿用 exact/partial（大小写一致才算含该词）", () => {
  it("全含=exact，部分=partial", async () => {
    const { client } = await setup();
    const p = searchPayload(await search(client, "Alpha beta", { path: MULTI_DOC, case_sensitive: true }));
    const rows = hitRows(p.results);
    const methodAt = (line: number) => rows.find((m) => Number(m[1]) === line)?.[2];
    expect(methodAt(2)).toBe("exact"); // Alpha beta 都在
    expect(methodAt(3)).toBe("partial"); // 只有 Alpha
    expect(methodAt(4)).toBe("partial"); // 只有 beta
  });
});

describe("开启时零命中不走 fuzzy（不返回拼写变体，也不谎称已试过）", () => {
  it("只会被 fuzzy 命中的查询：默认有命中，case_sensitive 返回空 + 诚实建议", async () => {
    const { client } = await setup();
    // "instal" 与 "install" 编辑距离 1：默认经 fuzzy 命中第 2 行
    const def = searchPayload(await search(client, "instal", { path: SPELL_DOC }));
    expect(def.total_hits).toBeGreaterThan(0);
    expect(hitRows(def.results).every((m) => m[2] === "fuzzy")).toBe(true);

    const csEnvelope = await search(client, "instal", { path: SPELL_DOC, case_sensitive: true });
    const cs = searchPayload(csEnvelope);
    expect(cs.total_hits).toBe(0);
    expect(cs.results).toBe("");
    const notices = csEnvelope.notices ?? [];
    expect(notices.some((n) => n.includes("case-sensitive") && n.includes("disabled"))).toBe(true);
    // 关键：不能声称"拼写变体兜底已试过"（fuzzy 根本没跑）
    expect(notices.some((n) => n.includes("spelling variants were already tried"))).toBe(false);
  });
});

describe("CJK 两模式结果一致（无大小写）", () => {
  it("双字与单字查询在两模式下命中行相同", async () => {
    const { client } = await setup();
    const cases = await Promise.all(
      ["安装", "装"].map(async (q) => {
        const off = searchPayload(await search(client, q, { path: CJK_DOC }));
        const on = searchPayload(await search(client, q, { path: CJK_DOC, case_sensitive: true }));
        return { off, on };
      }),
    );
    for (const { off, on } of cases) {
      expect(on.total_hits).toBe(off.total_hits);
      expect(hitLines(on.results)).toEqual(hitLines(off.results));
    }
  });
});

describe("参数契约（argsSchema 严格布尔；search 仍不收 doc_version）", () => {
  it('case_sensitive 传字符串 "true" → -32602 用法错误', async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read_search", arguments: { query: "x", path: CASE_DOC, case_sensitive: "true" } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("case_sensitive");
  });

  it("search 多传 doc_version 仍是 strict -32602（不接收版本戳）", async () => {
    const { client } = await setup();
    const err = await client
      .callTool({ name: "smart_read_search", arguments: { query: "x", path: CASE_DOC, doc_version: "abc" } })
      .catch((e: unknown) => e);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toContain("doc_version");
  });
});
