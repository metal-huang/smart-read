/**
 * 检索增强端到端（DESIGN 20261118 验收 §七）：走完整 MCP 链路验证
 * - 查询语法 -/+ /field:/转义/引号/http 不误判；
 * - 正则模式正常命中与四道护栏（长度/嵌套量词/编译 → -32602，正常 → 命中）；
 * - rank=structure 排序对比、非法 rank → -32602；
 * - tools/list 真实参数 6 项（query/path/limit/context/case_sensitive/rank）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";

const TMP = fileURLToPath(new URL("../.tmp/search-syntax/", import.meta.url));
const DOC = `${TMP}syntax.md`;
const FM = `${TMP}fm.md`;

interface SearchPayload {
  total_hits: number;
  shown_hits: number;
  truncated: boolean;
  results: string;
}

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

const search = async (client: Client, args: Record<string, unknown>): Promise<Envelope> => {
  const result = await client.callTool({ name: "smart_read_search", arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
};
const payload = (e: Envelope) => e.payload as SearchPayload;
const hitLines = (e: Envelope) =>
  payload(e)
    .results.split("\n")
    .map((l) => /^(\d+) (?:exact|partial|fuzzy|regex): /.exec(l))
    .filter((m) => m !== null)
    .map((m) => Number(m[1]));
const protocolError = async (client: Client, args: Record<string, unknown>) =>
  client.callTool({ name: "smart_read_search", arguments: args }).catch((e: unknown) => e as Error & { code?: number });

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  // 行号：1 # 指南 / 2 本页 install 介绍 / 3 ## 安装 / 4 使用 install 命令 / 5 ## 配置 / 6 配置 install 参数
  writeFileSync(
    DOC,
    ["# 指南", "本页 install 介绍。", "## 安装", "使用 install 命令。", "## 配置", "配置 install 参数。"].join("\n"),
    "utf8",
  );
  writeFileSync(
    FM,
    ["---", "title: sample", "zqxy: 甲乙丙", "---", "", "# 正文", "正文内容 甲乙丙"].join("\n"),
    "utf8",
  );
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("查询语法端到端", () => {
  it("默认无语法：与显式 rank=bm25 逐字节一致（回归）", async () => {
    const { client } = await setup();
    const a = await search(client, { query: "install", path: DOC });
    const b = await search(client, { query: "install", path: DOC, rank: "bm25" });
    expect(a.payload).toEqual(b.payload);
    expect(hitLines(a)).toEqual([2, 4, 6]);
  });

  it("-排除 / +必需 / field 限定均在完整链路生效", async () => {
    const { client } = await setup();
    expect(hitLines(await search(client, { query: "install -配置", path: DOC }))).toEqual([2, 4]);
    expect(hitLines(await search(client, { query: "+install +命令", path: DOC }))).toEqual([4]);
    expect(hitLines(await search(client, { query: "body:install", path: DOC }))).toEqual([2, 4, 6]);
    expect(hitLines(await search(client, { query: "title:指南", path: DOC }))).toEqual([1]);
  });

  it("tag 行 = frontmatter 区间：tag: 只命中 frontmatter 行", async () => {
    const { client } = await setup();
    expect(hitLines(await search(client, { query: "tag:甲乙丙", path: FM }))).toEqual([3]);
    expect(hitLines(await search(client, { query: "body:甲乙丙", path: FM }))).toEqual([7]);
  });

  it("转义与引号：\\- 字面、引号内不解析 sigil", async () => {
    const { client } = await setup();
    // "\-install" 退化为普通词 install（反斜杠被切词器忽略），仍按普通命中
    expect(hitLines(await search(client, { query: "\\-install", path: DOC }))).toEqual([2, 4, 6]);
    // 引号内 "title:指南" 不解析 field，退化为普通词“title/指南”的任一命中（标题行 1）
    expect(hitLines(await search(client, { query: '"title:指南"', path: DOC }))).toContain(1);
  });

  it("http://x 不被误判为字段", async () => {
    const { client } = await setup();
    const doc = `${TMP}http.md`;
    writeFileSync(doc, "# A\n访问 http://x 即可。", "utf8");
    expect(hitLines(await search(client, { query: "http://x", path: doc }))).toEqual([2]);
    rmSync(doc, { force: true });
  });
});

describe("正则模式端到端与护栏", () => {
  it("正常命中：/pattern/i 逐行命中，方法 regex", async () => {
    const { client } = await setup();
    const e = await search(client, { query: "/INST\\w*/i", path: DOC });
    expect(hitLines(e)).toEqual([2, 4, 6]);
    expect(payload(e).results).toContain("2 regex: ");
    expect(e.notices?.some((n) => n.includes("Regex mode"))).toBe(true);
  });

  it("深审绕过清单 → -32602：((a+))+$ 与 (a|aa)+$ 等（编译前拦截）", async () => {
    const { client } = await setup();
    const dangerous = [
      "((a+))+$",
      "(((a+)))+",
      "((a+))+",
      "(a|aa)+$",
      "(a|b|ab)+c",
      "(a|a)+",
      "(a|ab)+c",
      "(.*){2,}",
      "(.+)+",
      "(?:a+)+",
      "(a+?)+",
      "(a{1,3})+",
      "(\\w+\\s?)*$",
      "//",
      "//i",
    ];
    for (const p of dangerous) {
      const q = p.startsWith("/") ? p : `/${p}/`;
      // eslint-disable-next-line no-await-in-loop -- 逐条串行发协议请求验证护栏，无需并发
      const e = await protocolError(client, { query: q, path: DOC });
      expect(e.code, `期望 ${JSON.stringify(q)} 被拒`).toBe(-32602);
      expect(e.message).toMatch(/catastrophic backtracking|must not be empty/);
    }
  });

  it("长度 / 编译错误护栏", async () => {
    const { client } = await setup();
    const tooLong = await protocolError(client, { query: `/${"a".repeat(201)}/`, path: DOC });
    expect(tooLong.code).toBe(-32602);
    expect(tooLong.message).toMatch(/code points; the limit is 200/);
    const badSyntax = await protocolError(client, { query: "/a(/i", path: DOC });
    expect(badSyntax.code).toBe(-32602);
    expect(badSyntax.message).toMatch(/failed to compile/);
  });

  it("非法 term 语法（field: 后为空、只有排除词）→ -32602", async () => {
    const { client } = await setup();
    const emptyField = await protocolError(client, { query: "+title:", path: DOC });
    expect(emptyField.code).toBe(-32602);
    expect(emptyField.message).toMatch(/must be followed by a term/);
    const onlyNeg = await protocolError(client, { query: "-foo -bar", path: DOC });
    expect(onlyNeg.code).toBe(-32602);
    expect(onlyNeg.message).toMatch(/every term is excluded/);
  });

  it("P2-1：语法模式零命中不说“已试过拼写变体”", async () => {
    const { client } = await setup();
    const e = await search(client, { query: "title:绝不存在的词zzz", path: DOC });
    expect(payload(e).total_hits).toBe(0);
    const ns = e.notices ?? [];
    expect(ns.some((n) => n.includes("spelling variants were already tried"))).toBe(false);
    expect(ns.some((n) => n.includes("does not run the English spelling-variant fuzzy fallback"))).toBe(true);
  });
});

describe("P2-2：独立 -/+ 当分隔词（保留旧两词搜索）", () => {
  it("`retry - timeout` 等价 `retry timeout`（两词），不报 -32602", async () => {
    const { client } = await setup();
    const doc = `${TMP}dash.md`;
    writeFileSync(doc, "# 重试\nretry logic\n\ntimeout config", "utf8");
    const withDash = await search(client, { query: "retry - timeout", path: doc });
    const plain = await search(client, { query: "retry timeout", path: doc });
    expect(withDash.error).toBeUndefined();
    expect(hitLines(withDash)).toEqual([2, 4]);
    expect(hitLines(withDash)).toEqual(hitLines(plain));
    rmSync(doc, { force: true });
  });
});

describe("rank=structure 端到端与非法 rank", () => {
  it("term 模式结构排序与默认 bm25 对比", async () => {
    const { client } = await setup();
    const rankDoc = `${TMP}rank.md`;
    writeFileSync(rankDoc, ["# Install", "install body", "## Install", "install body"].join("\n"), "utf8");
    expect(hitLines(await search(client, { query: "install", path: rankDoc }))).toEqual([1, 2, 3, 4]);
    expect(hitLines(await search(client, { query: "install", path: rankDoc, rank: "structure" }))).toEqual([
      1, 3, 2, 4,
    ]);
    rmSync(rankDoc, { force: true });
  });

  it("非法 rank 值 → -32602", async () => {
    const { client } = await setup();
    const bad = await protocolError(client, { query: "install", path: DOC, rank: "relevance" });
    expect(bad.code).toBe(-32602);
    expect(bad.message).toContain("rank");
  });

  it("tools/list 参数为 6 项且含 rank", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "smart_read_search")!;
    expect(Object.keys(t.inputSchema.properties as object)).toEqual([
      "query",
      "path",
      "limit",
      "context",
      "case_sensitive",
      "rank",
    ]);
  });
});
