/**
 * hint 回放（2026-10-05 本地工程台账『§一-2』）：next_actions_hint / reading_guide 是服务端印给 Agent 的
 * 「可执行说明书」，但此前全仓没有一条测试把它真解析成参数再调一次——于是台账『§一-1』那种
 * 「outline 续读 hint 漏带 doc_version、照抄必 -32602」的 bug 能活到被发现。
 * 本文件的每条用例都做同一件事：把响应里印出的 hint 串原样解析回放，断言调用成功。
 * 证伪方式：把 stamp 从 outlineFromLineHint 里摘掉，第一条用例立即变红（zod refine -32602）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";

const TMP = fileURLToPath(new URL("../.tmp/hint-replay/", import.meta.url));
const BIG_OUTLINE_DOC = join(TMP, "big-outline.md");
const LONG_SEC_DOC = join(TMP, "long-section.md");
const FOLD_DOC = join(TMP, "fold-outline.md");

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  // 2100 个二层节：越过 outlineWindowMaxLines（2000），目录分页出 outline_from_line
  writeFileSync(BIG_OUTLINE_DOC, Array.from({ length: 2100 }, (_, i) => `## S${i}\n\nx\n`).join("\n"), "utf8");
  // 82 条三级目录：越过 outlineSkeletonEntryThreshold（80）→ 骨架折叠，触发 unfoldHint
  writeFileSync(
    FOLD_DOC,
    [
      "# 大目录\n",
      ...Array.from({ length: 27 }, (_, i) => `## C${i}\n\nx\n\n### C${i}.1\n\nx\n\n### C${i}.2\n\nx\n`),
    ].join("\n"),
    "utf8",
  );
  // 单节正文超过 sectionByteBudget（6000）：section 截断出 content_offset 游标
  writeFileSync(
    LONG_SEC_DOC,
    `# 长节\n\n${Array.from({ length: 1200 }, (_, i) => `第 ${i} 行填充文字填充文字填充文字`).join("\n\n")}\n`,
    "utf8",
  );
}

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "hint-replay-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

/** 把 hint 串（`tool(k=v, k2="v")`）解析成 { name, args }——值形：双引号 JSON、单引号字面量、整数 */
function parseHint(hint: string): { name: ToolName; args: Record<string, unknown> } {
  const m = hint.match(/^(\w+)\((.*)\)$/s);
  if (!m) throw new Error(`hint 不是可解析的调用串: ${hint}`);
  const args: Record<string, unknown> = {};
  for (const kv of m[2].matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|'[^']*'|-?\d+)/g)) {
    const raw = kv[2];
    args[kv[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw.startsWith("'") ? raw.slice(1, -1) : Number(raw);
  }
  return { name: m[1] as ToolName, args };
}

/** 回放一条 hint：-32602（照抄即失败）会让 callTool 抛 McpError，测试直接变红 */
async function replay(client: Client, hint: string, override: Record<string, unknown> = {}): Promise<Envelope> {
  const { name, args } = parseHint(hint);
  return call(client, name, { ...args, ...override });
}

beforeAll(writeDocs);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("hint 回放：outline 一族", () => {
  it("截断响应的续读 hint（next_actions_hint 与 reading_guide 两处）原样回放成功，且都带着 doc_version", async () => {
    const client = await setup();
    const first = await call(client, "smart_read_outline", { path: BIG_OUTLINE_DOC });
    const structure = (first.payload as { structure: { truncated: boolean; next_outline_from_line: number | null } })
      .structure;
    expect(structure.truncated).toBe(true);

    // next_actions_hint 里的续读条：必须印 doc_version（缺它就是照抄即 -32602 的废提示）
    const contHint = (first.next_actions_hint ?? []).find((h) => h.includes("outline_from_line="));
    expect(contHint).toBeDefined();
    expect(contHint).toContain("doc_version=");
    const next = await replay(client, contHint!);
    expect(next.structure_level).not.toBe("none");
    expect((next.payload as { structure: { outline?: string } }).structure.outline ?? "").toContain("## ");

    // reading_guide 里嵌的同款续读串（router 的 pagingNote 是第二个生成点，两处都得带戳）
    const guide = (first.payload as { reading_guide: string }).reading_guide;
    const embedded = guide.match(/smart_read_outline\([^)]*outline_from_line=[^)]*\)/);
    expect(embedded).not.toBeNull();
    expect(embedded![0]).toContain("doc_version=");
    const next2 = await replay(client, embedded![0]);
    expect(next2.structure_level).not.toBe("none");
  });

  it("目录首窗的下钻 hint（section_line/depth）原样回放成功", async () => {
    const client = await setup();
    // 下钻样例默认不附（DESIGN 20261117），显式打开 include_hints 验证它可原样回放
    const first = await call(client, "smart_read_outline", { path: BIG_OUTLINE_DOC, include_hints: true });
    const drill = (first.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("));
    expect(drill).toBeDefined();
    const rs = await replay(client, drill!);
    expect(rs.structure_level).toBe("full");
    expect((rs.payload as { content: string }).content).toContain("## S0");
  });

  it("折叠大纲的展开 hint：outline_from_line 半截也带 doc_version（#2：漏戳照抄必 -32602）", async () => {
    const client = await setup();
    const first = await call(client, "smart_read_outline", { path: FOLD_DOC });
    const structure = (first.payload as { structure: { presentation: { folded_below_level: number | null } } })
      .structure;
    expect(structure.presentation.folded_below_level).not.toBeNull();

    const hint = (first.next_actions_hint ?? []).find((h) => h.includes("deep subsections") && h.includes("folded"));
    expect(hint).toBeDefined();
    // 两条指示各带一次戳；证伪：摘掉 unfoldHint 里 outline_from_line 那半截的 stamp，本断言即红
    expect(hint!.match(/doc_version=/g)).toHaveLength(2);
    expect(hint!).toMatch(/outline_from_line=<[^>]*>, doc_version="/);

    // 戳值就是本窗回带的那一枚：照它构造 outline_from_line 续读调用，不 -32602
    const stamp = hint!.match(/doc_version=("(?:[^"\\]|\\.)*")/)![1];
    expect(JSON.parse(stamp)).toBe(first.doc_version);
    const next = await call(client, "smart_read_outline", {
      path: FOLD_DOC,
      outline_from_line: 2,
      doc_version: JSON.parse(stamp) as string,
    });
    expect(next.structure_level).not.toBe("none");
  });
});

describe("hint 回放：section 一族", () => {
  it("截断节的 content_offset 续读 hint 原样回放成功", async () => {
    const client = await setup();
    const opened = await call(client, "smart_read_outline", { path: LONG_SEC_DOC });
    const first = await call(client, "smart_read_section", {
      path: LONG_SEC_DOC,
      heading: "长节",
      doc_version: opened.doc_version,
    });
    expect((first.payload as { truncated: boolean }).truncated).toBe(true);
    const contHint = (first.next_actions_hint ?? []).find((h) => h.includes("content_offset="));
    expect(contHint).toBeDefined();
    expect(contHint).toContain("doc_version=");
    const next = await replay(client, contHint!);
    expect(next.structure_level).toBe("full");
    expect((next.payload as { content: string }).content.length).toBeGreaterThan(0);
  });
});

describe("hint 回放：search 一族", () => {
  it("命中后的下钻 hint 原样回放成功；search 自指 hint 换掉占位 query 后回放成功", async () => {
    const client = await setup();
    const rs = await call(client, "smart_read_search", { path: LONG_SEC_DOC, query: "填充文字", limit: 3 });
    expect((rs.payload as { total_hits: number }).total_hits).toBeGreaterThan(0);

    // 命中下钻 hint（sectionLine / 巨节时 sectionStart）：原样回放
    const drill = (rs.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("));
    expect(drill).toBeDefined();
    const sec = await replay(client, drill!);
    expect(sec.structure_level).toBe("full");

    // searchHint 的 query 是占位符 '<关键词或问题>'（现印英文 '<keywords_or_question>'）——解析出 path、换真词回放
    const searchAgain = (rs.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_search("));
    expect(searchAgain).toBeDefined();
    const rs2 = await replay(client, searchAgain!, { query: "填充文字" });
    expect((rs2.payload as { total_hits: number }).total_hits).toBeGreaterThan(0);
  });
});
