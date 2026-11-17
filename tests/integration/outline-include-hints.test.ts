/**
 * outline 教学样例按需开关 include_hints（DESIGN 20261117_outline提示按需开关）：
 * - include_hints=false（默认）：next_actions_hint 不附固定教学样例（section 样例 + search 样例、空目录的 searchHint），
 *   但功能型 hint（续读游标、frontmatter 补取、折叠展开）无条件保留；功能 hint 都没有时整体省略。
 * - include_hints=true：两条教学样例逐字出现，行为与开关前一致。
 * 首窗格式说明 notice 不受开关影响，两种取值下都在。
 *
 * 证伪：把 include_hints=false 分支的样例照旧 push 回去，默认档用例立即变红。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { outlineEntries } from "../../tools/csv.js";
import { forwardSlash } from "../helpers/paths.js";

const TMP = fileURLToPath(new URL("../.tmp/outline-include-hints/", import.meta.url));
const PLAIN_DOC = join(TMP, "plain.md");
const BIG_DOC = join(TMP, "big-outline.md");
const FOLD_DOC = join(TMP, "fold-outline.md");
const FM_DOC = join(TMP, "frontmatter.md");

function writeDocs(): void {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(PLAIN_DOC, "# 标题\n\n正文一\n\n## 小节\n\n正文二\n", "utf8");
  // 2100 个二层节：越过 outlineWindowMaxLines（2000）→ truncated + 续读游标
  writeFileSync(BIG_DOC, Array.from({ length: 2100 }, (_, i) => `## S${i}\n\nx\n`).join("\n"), "utf8");
  // 82 条目录：越过折叠阈值（80）→ 折叠 + 展开 hint
  writeFileSync(
    FOLD_DOC,
    [
      "# 大目录\n",
      ...Array.from({ length: 27 }, (_, i) => `## C${i}\n\nx\n\n### C${i}.1\n\nx\n\n### C${i}.2\n\nx\n`),
    ].join("\n"),
    "utf8",
  );
  // 有文档头：默认不交付原文 → frontmatter 补取 hint
  writeFileSync(FM_DOC, "---\ntitle: 手册\ntags: [a, b]\n---\n\n# 标题\n\n正文\n", "utf8");
}

beforeAll(writeDocs);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

async function setup(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "outline-include-hints-client", version: "0.0.1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

async function call(client: Client, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name: "smart_read_outline", arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

type Structure = Parameters<typeof outlineEntries>[0] & { truncated: boolean };

function structureOf(env: Envelope): Structure {
  return (env.payload as { structure: Structure }).structure;
}

function hintsOf(env: Envelope): string[] {
  return env.next_actions_hint ?? [];
}

const hasSectionSample = (env: Envelope): boolean => hintsOf(env).some((h) => h.startsWith("smart_read_section("));
const hasSearchSample = (env: Envelope): boolean => hintsOf(env).some((h) => h.startsWith("smart_read_search("));

describe("include_hints 默认 false：不附固定教学样例", () => {
  it("普通文档（无功能 hint）→ next_actions_hint 整体省略", async () => {
    const client = await setup();
    const [envDefault, envFalse] = await Promise.all([
      call(client, { path: PLAIN_DOC }),
      call(client, { path: PLAIN_DOC, include_hints: false }),
    ]);
    for (const env of [envDefault, envFalse]) {
      expect(structureOf(env).truncated).toBe(false);
      expect(env.next_actions_hint).toBeUndefined();
    }
  });

  it("默认档不出现 section/search 教学样例", async () => {
    const client = await setup();
    const env = await call(client, { path: BIG_DOC });
    expect(hasSectionSample(env)).toBe(false);
    expect(hasSearchSample(env)).toBe(false);
  });
});

describe("include_hints=true：两条教学样例逐字出现", () => {
  it("普通文档恰好回两条样例，内容与开关前逐字一致", async () => {
    const client = await setup();
    const env = await call(client, { path: PLAIN_DOC, include_hints: true });
    const first = outlineEntries(structureOf(env))[0].line_range[0];
    const path = JSON.stringify(forwardSlash(PLAIN_DOC));
    const docVersion = JSON.stringify(env.doc_version);
    expect(env.next_actions_hint).toEqual([
      `smart_read_section(section_line=${first}, depth=0, path=${path}, doc_version=${docVersion})`,
      `smart_read_search(query='<keywords_or_question>', path=${path})`,
    ]);
  });
});

describe("功能型 hint 不受开关影响", () => {
  it("truncated 文档两种取值都带续读游标；true 另加两条样例", async () => {
    const client = await setup();
    const off = await call(client, { path: BIG_DOC });
    const on = await call(client, { path: BIG_DOC, include_hints: true });
    expect(structureOf(off).truncated).toBe(true);
    expect(hintsOf(off).some((h) => h.includes("outline_from_line="))).toBe(true);
    expect(hasSectionSample(off)).toBe(false);
    expect(hasSearchSample(off)).toBe(false);
    expect(hintsOf(on).some((h) => h.includes("outline_from_line="))).toBe(true);
    expect(hasSectionSample(on)).toBe(true);
    expect(hasSearchSample(on)).toBe(true);
  });

  it("折叠文档两种取值都带展开 hint", async () => {
    const client = await setup();
    const off = await call(client, { path: FOLD_DOC });
    const on = await call(client, { path: FOLD_DOC, include_hints: true });
    for (const env of [off, on]) {
      expect(hintsOf(env).some((h) => h.includes("deep subsections") && h.includes("folded"))).toBe(true);
    }
    expect(hasSectionSample(off)).toBe(false);
    expect(hasSectionSample(on)).toBe(true);
  });

  it("frontmatter 未交付时两种取值都带补取 hint", async () => {
    const client = await setup();
    const off = await call(client, { path: FM_DOC });
    const on = await call(client, { path: FM_DOC, include_hints: true });
    for (const env of [off, on]) {
      expect(hintsOf(env).some((h) => h.includes("frontmatter_raw=true"))).toBe(true);
    }
    expect(hasSectionSample(off)).toBe(false);
    expect(hasSectionSample(on)).toBe(true);
  });
});

describe("首窗格式说明 notice 不受开关影响", () => {
  it("普通文档两种取值下都带 Outline format notice", async () => {
    const client = await setup();
    const off = await call(client, { path: PLAIN_DOC });
    const on = await call(client, { path: PLAIN_DOC, include_hints: true });
    for (const env of [off, on]) {
      expect((env.notices ?? []).some((n) => n.startsWith("Outline format:"))).toBe(true);
    }
  });
});
