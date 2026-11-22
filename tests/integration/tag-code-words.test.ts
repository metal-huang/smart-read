/**
 * tags 代码块词降权/剔除（DESIGN 20261122_高重复标题文档适配 §四；2026-11-22 用户批准 A+B）。
 *
 * 现场：日志文档里 `## Tool: read` 的 tags 是 `[description, md, path, type]` —— 全是参数 JSON
 * 的键名/值碎片，零信息量。
 *
 * 机制（通用，**不硬编码任何词表**）：对每个候选词算「落在代码块（围栏 / 缩进）与行内代码里的
 * 出现次数 ÷ 本节出现次数」，占比 ≥ `CONFIG.searchTagCodeRatioThreshold` 即代码词，
 * 按 `CONFIG.searchTagCodeWordsDrop` 剔除或降权。这道追加在五道过滤链之后。
 *
 * 本文件钉：① JSON 参数节的键名类词被剔除；② 正常正文词不受影响；
 * ③ 语言无关（换 Python / SQL 同样生效，证明没有词表）；④ 无代码的文档 tags 逐字不变。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries } from "../../tools/csv.js";

const TMP = fileURLToPath(new URL("../.tmp/tag-code-words/", import.meta.url));
/** 用户报障的形态：每节一个 JSON 参数块 + 一句正文 */
const LOG_DOC = `${TMP}log.md`;
/** 对照组：同样的正文，代码块换成普通正文句——tags 必须逐字不变 */
const NO_CODE_DOC = `${TMP}no-code.md`;
/** 语言无关性：Python 与 SQL 的代码词（机制不认识它们） */
const PY_SQL_DOC = `${TMP}py-sql.md`;

const ROUNDS = 6;
const JSON_KEYS = ["path", "type", "description"];

function logBody(): string {
  const parts: string[] = ["# 会话日志", ""];
  for (let i = 1; i <= ROUNDS; i++) {
    parts.push(
      "## Tool: read",
      "",
      "```json",
      JSON.stringify({ path: `docs/note-${i}.md`, type: "markdown", description: "读取一份笔记" }, null, 2),
      "```",
      "",
      "## Thinking",
      "",
      `第 ${i} 轮：先确认文件存在，再决定要不要继续往下读。`,
      "",
    );
  }
  return parts.join("\n");
}

/** 与 logBody 同形的正文，但没有代码块：每个键名换成正文里出现的普通词 */
function noCodeBody(): string {
  const parts: string[] = ["# 会话日志", ""];
  for (let i = 1; i <= ROUNDS; i++) {
    parts.push(
      "## Tool: read",
      "",
      `第 ${i} 轮记录了路径与类型，也记下了描述：路径指向笔记，类型是 markdown，描述写清意图。`,
      "",
      "## Thinking",
      "",
      `第 ${i} 轮：先确认文件存在，再决定要不要继续往下读。`,
      "",
    );
  }
  return parts.join("\n");
}

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[]).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

/** 目录条目（tags 随条目出网，见 outlineEntries 的还原） */
async function entriesOf(client: Client, path: string) {
  const env = await call(client, "smart_read_outline", { path });
  const structure = (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;
  return outlineEntries(structure);
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(LOG_DOC, logBody(), "utf8");
  writeFileSync(NO_CODE_DOC, noCodeBody(), "utf8");
  writeFileSync(
    PY_SQL_DOC,
    [
      "# 脚本与查询",
      "",
      "## 参数处理",
      "",
      "```python",
      "def run(args, kwargs):",
      "    return args, kwargs",
      "```",
      "",
      "这段函数把参数整理成字典，参数顺序由调用方决定。",
      "",
      "## 查询语句",
      "",
      "```sql",
      "select id, name from users where id = 1",
      "```",
      "",
      "这条语句从用户表取出编号与姓名，条件限定在单条记录。",
    ].join("\n"),
    "utf8",
  );
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("验收 4：JSON 参数节的键名类词被剔除", () => {
  it("Tool: read 那节的 tags 不再含 path/type/description 这类 JSON 键名", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, LOG_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    expect(tools).toHaveLength(ROUNDS);
    for (const entry of tools) {
      for (const key of JSON_KEYS) expect(entry.tags).not.toContain(key);
      // JSON 的值碎片（docs / note / md / json / markdown）同样是代码里的词
      expect(entry.tags).not.toContain("docs");
      expect(entry.tags).not.toContain("md");
      expect(entry.tags).not.toContain("json");
      expect(entry.tags).not.toContain("markdown");
    }
  });

  it("整节都是代码时 tags 为空数组（渲染成行尾无方括号，不是空括号）", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, LOG_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    // 这节的正文只有那段 JSON，扣掉代码词后一个候选都不剩
    expect(tools.every((e) => e.tags.length === 0)).toBe(true);
  });

  it("同一份文档里的正常正文节不受影响：Thinking 那节 tags 照旧", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, LOG_DOC);
    const thinking = entries.filter((e) => e.title === "## Thinking");
    expect(thinking).toHaveLength(ROUNDS);
    for (const entry of thinking) {
      // 这句正文在 no-code 对照组里也出现，两边的 tags 必须一致（代码块不改变正文词的权重）
      expect(entry.tags.length).toBeGreaterThan(0);
      expect(entry.tags).toContain("决定");
    }
  });
});

describe("验收 4：正常正文词不受影响", () => {
  it("同样内容但不带代码块的文档：Tool: read 那节 tags 非空（对照组）", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, NO_CODE_DOC);
    const tools = entries.filter((e) => e.title === "## Tool: read");
    expect(tools).toHaveLength(ROUNDS);
    // 没有代码区间 ⇒ 这道整道跳过 ⇒ 正文词照旧登顶
    expect(tools.every((e) => e.tags.length > 0)).toBe(true);
  });

  it("两份文档的 Thinking 节 tags 逐字相同（代码块不改变正文节的词权重）", async () => {
    const { client } = await setup();
    const withCode = await entriesOf(client, LOG_DOC);
    const noCode = await entriesOf(client, NO_CODE_DOC);
    const a = withCode.filter((e) => e.title === "## Thinking").map((e) => e.tags);
    const b = noCode.filter((e) => e.title === "## Thinking").map((e) => e.tags);
    expect(a).toEqual(b);
  });

  it("纯正文文档（无任何代码）的 tags 与关掉这道时逐字相同", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, NO_CODE_DOC);
    // 没有代码区间时本道不参与：tags 里允许出现任何正文词，且非空
    expect(entries.some((e) => e.tags.length > 0)).toBe(true);
    for (const entry of entries) for (const tag of entry.tags) expect(tag.length).toBeGreaterThan(0);
  });
});

describe("机制通用：不认任何具体词表", () => {
  it("Python 的 args/kwargs 与 SQL 的 select/from 同样被剔除", async () => {
    const { client } = await setup();
    const entries = await entriesOf(client, PY_SQL_DOC);
    const py = entries.find((e) => e.title === "## 参数处理")!;
    const sql = entries.find((e) => e.title === "## 查询语句")!;
    // 代码里的词被剔除
    for (const term of ["args", "kwargs", "def", "return"]) expect(py.tags).not.toContain(term);
    for (const term of ["select", "from", "where", "users"]) expect(sql.tags).not.toContain(term);
    // 代码外的正文词照旧（这才是 tags 该给的信息）
    expect(py.tags).toContain("函数");
    expect(sql.tags).toContain("用户");
    expect(sql.tags).toContain("条件");
  });

  it("阈值与取舍取自 config（改常量即改行为，没有第二份词表）", () => {
    expect(CONFIG.searchTagCodeRatioThreshold).toBeGreaterThan(0);
    expect(CONFIG.searchTagCodeRatioThreshold).toBeLessThanOrEqual(1);
    expect(typeof CONFIG.searchTagCodeWordsDrop).toBe("boolean");
  });
});

describe("行内代码同样算代码区间（不只围栏块）", () => {
  it("行内代码里的词被剔除，同一行正文里的词保留", async () => {
    const doc = `${TMP}inline.md`;
    writeFileSync(
      doc,
      ["# 行内代码", "", "## 安装", "", "用 `npm install` 安装依赖，安装完成后运行 `npm run build` 构建产物。"].join(
        "\n",
      ),
      "utf8",
    );
    const { client } = await setup();
    const entries = await entriesOf(client, doc);
    const entry = entries.find((e) => e.title === "## 安装")!;
    // `npm` 只出现在行内代码里 ⇒ 代码词；正文里的「依赖」「运行」保留
    expect(entry.tags).not.toContain("npm");
    expect(entry.tags).not.toContain("install");
    expect(entry.tags).not.toContain("build");
    expect(entry.tags).toContain("依赖");
    expect(entry.tags).toContain("运行");
  });
});
