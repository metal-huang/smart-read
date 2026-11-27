/** section 直接子节清单双闸与 outline 恢复路径的真实 MCP 回归。 */
import { beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections, type IndexedNode } from "../../src/pipeline/sectionIndexer.js";
import { readSection } from "../../src/pipeline/sectionReader.js";
import { outlineEntries } from "../../tools/csv.js";
import type { Envelope, Presentation, ToolName } from "../../src/types.js";
import type { RequestMetric } from "../../src/metrics.js";

const TMP = fileURLToPath(new URL("../.tmp/section-children-window/", import.meta.url));
const DOCS = {
  wide: join(TMP, "wide.md"),
  long: join(TMP, "long.md"),
  dual: join(TMP, "dual.md"),
  deep: join(TMP, "deep.md"),
  jump: join(TMP, "jump.md"),
  escaped: join(TMP, "escaped.md"),
  count50: join(TMP, "count-50.md"),
  plain: join(TMP, "plain.md"),
};

interface SectionPayload {
  line_range: [number, number];
  content: string;
  content_bytes: number;
  remaining_bytes: number;
  truncated: boolean;
  next_content_offset: number | null;
  children: Array<{ line: number; title: string; size_bytes: number; omitted: boolean }>;
  children_total: number;
  children_truncated: boolean;
  children_outline_from_line: number | null;
}

interface OutlinePayload {
  structure: {
    outline: string;
    truncated: boolean;
    next_outline_from_line: number | null;
    presentation: Presentation;
  };
}

let client: Client;
const versions = new Map<string, string>();
const metrics: RequestMetric[] = [];

async function callTool(name: ToolName, args: Record<string, unknown>): Promise<{ envelope: Envelope; bytes: number }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return { envelope: JSON.parse(text) as Envelope, bytes: Buffer.byteLength(text, "utf8") };
}

const section = (path: string, args: Record<string, unknown>) =>
  callTool("smart_read_section", { path, doc_version: versions.get(path)!, ...args });

function indexedNode(path: string, predicate: (node: IndexedNode) => boolean): IndexedNode {
  const { index } = indexSections(parseStructure(readFileSync(path, "utf8")));
  return Array.from(index.values()).find(predicate)!;
}

/** 严格按 hint 入口逐页走真实 outline，再取父节行号范围内的直接子节。 */
async function collectDirectChildren(path: string, parent: IndexedNode): Promise<number[]> {
  const lines: number[] = [];
  const expectedLines = new Set(parent.children.map((child) => child.lineRange[0]));
  let fromLine = parent.lineRange[0];
  let hops = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- 下一窗行号来自上一窗，恢复路径必须串行回放
    const { envelope, bytes } = await callTool("smart_read_outline", {
      path,
      outline_from_line: fromLine,
      doc_version: versions.get(path)!,
    });
    expect(envelope.error).toBeUndefined();
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const structure = (envelope.payload as OutlinePayload).structure;
    const entries = outlineEntries(structure);
    lines.push(
      ...entries
        .filter(
          (entry) =>
            entry.line_range[0] >= parent.lineRange[0] &&
            entry.line_range[0] <= parent.lineRange[1] &&
            expectedLines.has(entry.line_range[0]),
        )
        .map((entry) => entry.line_range[0]),
    );
    if (!structure.truncated) break;
    fromLine = structure.next_outline_from_line!;
    if (++hops > 100) throw new Error("outline recovery did not converge");
  }
  return lines;
}

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  const shortChildren = (count: number) =>
    Array.from({ length: count }, (_, i) => `## child-${i}\n\nshort body ${i}\n`).join("\n");
  writeFileSync(DOCS.wide, `# wide root\n\n${shortChildren(1000)}`, "utf8");
  writeFileSync(DOCS.count50, `# fifty\n\n${shortChildren(50)}`, "utf8");
  writeFileSync(
    DOCS.long,
    `# long titles\n\n${Array.from({ length: 50 }, (_, i) => `## ${"长".repeat(600)}-${i}\n\nbody\n`).join("\n")}`,
    "utf8",
  );
  // 正文远超 depth 双闸（48000B / 16000 码元）⇒ depth=1 也截断；70 个短子节走条数闸。两类截断同时出现
  writeFileSync(DOCS.dual, `# dual\n\n${"甲".repeat(20000)}\n\n${shortChildren(70)}`, "utf8");
  const deepChildren = Array.from({ length: 51 }, (_, i) => `#### deep-child-${i}\n\nbody\n`);
  const fillers = Array.from({ length: 30 }, (_, i) => `# filler-${i}\n\nbody\n`);
  writeFileSync(
    DOCS.deep,
    [
      "# root\n\nbody\n",
      "## middle\n\nbody\n",
      "### narrow\n\nbody\n",
      "#### hidden-narrow-child\n\nbody\n",
      "### deep-wide\n\nbody\n",
      ...deepChildren,
      ...fillers,
    ].join("\n"),
    "utf8",
  );
  const jumpChildren = Array.from({ length: 51 }, (_, i) => `###### jump-child-${i}\n\nbody\n`);
  writeFileSync(
    DOCS.jump,
    [
      "# root\n\nbody\n",
      "## middle\n\nbody\n",
      "### branch\n\nbody\n",
      "#### jump-parent\n\nbody\n",
      ...jumpChildren,
      ...fillers,
    ].join("\n"),
    "utf8",
  );
  const escapedChildren = Array.from({ length: 50 }, (_, i) => `## ${'"'.repeat(300)}-${i}\n\nchild body ${i}\n`).join(
    "\n",
  );
  writeFileSync(DOCS.escaped, `# escaped\n${'"'.repeat(20000)}\n\n${escapedChildren}`, "utf8");
  writeFileSync(DOCS.plain, "preamble\n\n# plain\n\nbody\n\n## one\n\n1\n\n## two\n\n2\n", "utf8");

  const server = createSmartReadServer(
    new Runtime({
      configPath: join(TMP, "absent-config.json"),
      metricsSink: { record: (metric) => metrics.push(metric) },
    }),
  );
  client = new Client({ name: "section-children-window", version: "0.0.1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  for (const path of Object.values(DOCS)) {
    // eslint-disable-next-line no-await-in-loop -- 逐份初始化并立即登记对应版本，避免异步填表顺序掩盖路径归属
    versions.set(path, (await callTool("smart_read_outline", { path })).envelope.doc_version!);
  }
});

describe("1000 个短直接子节", () => {
  it("真实 MCP 整次响应受 40 KB 闸约束，并给出条数闸 notice 与可回放 outline 入口", async () => {
    const { envelope, bytes } = await section(DOCS.wide, { section_line: 1, depth: 0 });
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    const payload = envelope.payload as SectionPayload;
    expect(payload.children).toHaveLength(CONFIG.sectionChildrenMaxCount);
    expect(payload.children_total).toBe(1000);
    expect(payload.children_truncated).toBe(true);
    expect(payload.children_outline_from_line).toBe(1);
    // 2026-11-27：children 不再回带 section_id（DESIGN 去掉wire上的section_id）。
    // 清单身份改用 line —— 它就是入口凭据本身，比 id 更贴合"抄了就能读"的契约。
    expect(payload.children.map((child) => child.line)).toEqual(
      Array.from({ length: CONFIG.sectionChildrenMaxCount }, (_, i) => 3 + i * 4),
    );
    expect(payload.children.every((child) => !("section_id" in child))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(payload.children), "utf8")).toBeLessThanOrEqual(
      CONFIG.sectionChildrenMaxBytes,
    );
    expect(envelope.notices?.some((n) => n.includes("delivered 50 of 1000") && n.includes("count limit"))).toBe(true);
    const hint = envelope.next_actions_hint?.find(
      (h) => h.startsWith("smart_read_outline(") && h.includes("outline_from_line=1"),
    );
    expect(hint).toContain(`doc_version=${JSON.stringify(envelope.doc_version)}`);
    const hints = envelope.next_actions_hint ?? [];
    const recoveryIndex = hints.indexOf(hint!);
    const searchIndex = hints.findIndex((h) => h.startsWith("smart_read_search("));
    expect(recoveryIndex).toBeGreaterThanOrEqual(0);
    expect(searchIndex).toBeGreaterThan(recoveryIndex);

    const replay = await callTool("smart_read_outline", {
      path: DOCS.wide,
      outline_from_line: payload.children_outline_from_line!,
      doc_version: envelope.doc_version!,
    });
    expect(replay.envelope.error).toBeUndefined();
  });

  it("根层超宽节逐页恢复全部 1000 个直接子节，行号不重不漏", async () => {
    const root = indexedNode(DOCS.wide, (node) => node.id === "s-wide-root");
    expect(await collectDirectChildren(DOCS.wide, root)).toEqual(root.children.map((child) => child.lineRange[0]));
  });
});

describe("双闸边界与普通行为", () => {
  it("50 个长标题在条数未到 50 时由双闸截短（中文标题先撞码元闸）", async () => {
    const { envelope, bytes } = await section(DOCS.long, { section_line: 1 });
    const payload = envelope.payload as SectionPayload;
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(payload.children.length).toBeLessThan(50);
    expect(payload.children_total).toBe(50);
    expect(payload.children_truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(payload.children), "utf8")).toBeLessThanOrEqual(
      CONFIG.sectionChildrenMaxBytes,
    );
    expect(Array.from(JSON.stringify(payload.children)).length).toBeLessThanOrEqual(
      CONFIG.sectionChildrenMaxCodepoints,
    );
    expect(envelope.notices?.some((n) => n.includes(`${CONFIG.sectionChildrenMaxCodepoints}-codepoint`))).toBe(true);
  });

  it("恰好 50 个短子节不截短；普通少子节无截短 notice/hint", async () => {
    const fifty = await section(DOCS.count50, { section_line: 1 });
    const fiftyPayload = fifty.envelope.payload as SectionPayload;
    expect(fiftyPayload.children).toHaveLength(50);
    expect(fiftyPayload.children_total).toBe(50);
    expect(fiftyPayload.children_truncated).toBe(false);
    expect(fiftyPayload.children_outline_from_line).toBeNull();

    const plain = await section(DOCS.plain, { section_line: 3, depth: 1 });
    const plainPayload = plain.envelope.payload as SectionPayload;
    expect(plainPayload.children.map((child) => child.title)).toEqual(["## one", "## two"]);
    expect(plainPayload.children_total).toBe(2);
    expect(plainPayload.children_truncated).toBe(false);
    expect(plain.envelope.notices?.some((n) => n.includes("Section children list truncated")) ?? false).toBe(false);
    expect(plain.envelope.next_actions_hint?.some((h) => h.includes("outline_from_line=")) ?? false).toBe(false);
  });

  it("文头零散行恒定回带 children 零值字段", async () => {
    const { envelope } = await section(DOCS.plain, { section_line: 1 });
    const payload = envelope.payload as SectionPayload;
    expect(payload.children).toEqual([]);
    expect(payload.children_total).toBe(0);
    expect(payload.children_truncated).toBe(false);
    expect(payload.children_outline_from_line).toBeNull();
  });
});

describe("深层恢复与正文/子节双截断", () => {
  it("第三层超宽父节的 51 个直接子节逐页找全，非超宽深层父节仍折叠", async () => {
    const wide = indexedNode(DOCS.deep, (node) => node.id === "s-root--middle--deep-wide");
    const { envelope } = await section(DOCS.deep, { section_line: wide.lineRange[0] });
    const payload = envelope.payload as SectionPayload;
    expect(payload.children_total).toBe(51);
    expect(payload.children).toHaveLength(50);
    expect(payload.children_outline_from_line).toBe(wide.lineRange[0]);
    expect(await collectDirectChildren(DOCS.deep, wide)).toEqual(wide.children.map((child) => child.lineRange[0]));

    const allPresented: number[] = [];
    let fromLine: number | undefined;
    let exceptionNoticed = false;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- 逐页验证呈现序列，续读游标依赖上一窗
      const { envelope: outline } = await callTool("smart_read_outline", {
        path: DOCS.deep,
        ...(fromLine === undefined ? {} : { outline_from_line: fromLine }),
        doc_version: versions.get(DOCS.deep)!,
      });
      if (fromLine === undefined) {
        exceptionNoticed =
          outline.notices?.some(
            (notice) =>
              notice.includes("Exception: when smart_read_section would truncate") && notice.includes("at any depth"),
          ) ?? false;
      }
      const structure = (outline.payload as OutlinePayload).structure;
      allPresented.push(...outlineEntries(structure).map((entry) => entry.line_range[0]));
      if (!structure.truncated) break;
      fromLine = structure.next_outline_from_line!;
    }
    const narrow = indexedNode(DOCS.deep, (node) => node.id === "s-root--middle--narrow");
    expect(exceptionNoticed).toBe(true);
    expect(allPresented).not.toContain(narrow.children[0].lineRange[0]);
  });
});

describe("最终序列化回校与跳级恢复", () => {
  it("h4 父节的 h6 直接子节不因标题跳级而在恢复核对中丢失", async () => {
    const parent = indexedNode(DOCS.jump, (node) => node.id === "s-root--middle--branch--jump-parent");
    expect(parent.children).toHaveLength(51);
    expect(parent.children.every((child) => child.level === 6)).toBe(true);
    const { envelope } = await section(DOCS.jump, { section_line: parent.lineRange[0] });
    const payload = envelope.payload as SectionPayload;
    expect(payload.children_truncated).toBe(true);
    expect(payload.children_outline_from_line).toBe(parent.lineRange[0]);
    expect(await collectDirectChildren(DOCS.jump, parent)).toEqual(parent.children.map((child) => child.lineRange[0]));
  });

  it("JSON 转义放大时逐页受最终字节闸，续读拼接全等且候选响应不重复记遥测", async () => {
    const source = readFileSync(DOCS.escaped, "utf8");
    const parsed = parseStructure(source);
    const { roots, index } = indexSections(parsed);
    const expected = readSection(roots[0], index, source, buildLineStarts(source), 1, undefined, {
      maxBytes: Number.MAX_SAFE_INTEGER,
      maxCodepoints: Number.MAX_SAFE_INTEGER,
    }).payload.content;

    let offset = 0;
    let assembled = "";
    let finished = false;
    let firstPayload: SectionPayload | undefined;
    let firstVersion = "";
    let childLines: number[] = [];
    for (let hop = 0; hop < 100; hop++) {
      const sectionMetricsBefore = metrics.filter((metric) => metric.tool === "smart_read_section").length;
      // eslint-disable-next-line no-await-in-loop -- 下一页 offset 必须取上一页回带，逐页验证最终真实响应
      const { envelope, bytes } = await section(DOCS.escaped, {
        section_line: 1,
        depth: 1,
        ...(offset === 0 ? {} : { content_offset: offset }),
      });
      expect(envelope.error).toBeUndefined();
      expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
      expect(metrics.filter((metric) => metric.tool === "smart_read_section")).toHaveLength(sectionMetricsBefore + 1);
      const payload = envelope.payload as SectionPayload;
      expect(payload.content_bytes).toBe(Buffer.byteLength(payload.content, "utf8"));
      expect(payload.remaining_bytes).toBe(Buffer.byteLength(expected.slice(offset), "utf8") - payload.content_bytes);
      // 逐跳的 children 清单必须稳定（2026-11-27 起用 line 对账：wire 已不带 section_id）
      expect(payload.children.map((child) => child.line)).toEqual(
        childLines.length > 0 ? childLines : payload.children.map((child) => child.line),
      );
      if (firstPayload === undefined) {
        firstPayload = payload;
        firstVersion = envelope.doc_version!;
        childLines = payload.children.map((child) => child.line);
        expect(payload.truncated).toBe(true);
        expect(payload.children_truncated).toBe(true);
        expect(payload.children.every((child) => child.omitted)).toBe(true);
        const hints = envelope.next_actions_hint ?? [];
        expect(hints[0]).toContain(`content_offset=${payload.next_content_offset}`);
        expect(hints.some((hint) => hint.includes("outline_from_line=1"))).toBe(true);
      }
      expect(payload.children_total).toBe(firstPayload.children_total);
      expect(payload.children_truncated).toBe(true);
      expect(payload.children_outline_from_line).toBe(1);
      assembled += payload.content;
      if (!payload.truncated) {
        expect(payload.next_content_offset).toBeNull();
        finished = true;
        break;
      }
      expect(payload.next_content_offset).toBeGreaterThan(offset);
      offset = payload.next_content_offset!;
    }
    expect(finished).toBe(true);
    expect(assembled).toBe(expected);

    const outline = await callTool("smart_read_outline", {
      path: DOCS.escaped,
      outline_from_line: firstPayload!.children_outline_from_line!,
      doc_version: firstVersion,
    });
    expect(outline.envelope.error).toBeUndefined();
  });
});

describe("正文与子节双截断", () => {
  it("depth=0/depth=1/content_offset 清单一致；两类截断 hint 都真实回放成功", async () => {
    const first = await section(DOCS.dual, { section_line: 1, depth: 0 });
    const payload = first.envelope.payload as SectionPayload;
    expect(payload.truncated).toBe(true);
    expect(payload.children_truncated).toBe(true);
    expect(payload.next_content_offset).not.toBeNull();
    const hints = first.envelope.next_actions_hint ?? [];
    expect(hints[0]).toContain(`content_offset=${payload.next_content_offset}`);
    const recoveryIndex = hints.findIndex((h) => h.includes("outline_from_line=1"));
    const searchIndex = hints.findIndex((h) => h.startsWith("smart_read_search("));
    expect(recoveryIndex).toBeGreaterThan(0);
    expect(searchIndex).toBeGreaterThan(recoveryIndex);

    const depth1 = await section(DOCS.dual, { section_line: 1, depth: 1 });
    const continued = await section(DOCS.dual, {
      section_line: 1,
      content_offset: payload.next_content_offset!,
    });
    expect(continued.envelope.error).toBeUndefined();
    expect(continued.envelope.payload && typeof continued.envelope.payload === "object").toBe(true);
    for (const other of [depth1, continued]) {
      const current = other.envelope.payload as SectionPayload;
      expect(current.children).toEqual(payload.children);
      expect(current.children_total).toBe(payload.children_total);
      expect(current.children_truncated).toBe(true);
      expect(current.children_outline_from_line).toBe(1);
    }

    const outline = await callTool("smart_read_outline", {
      path: DOCS.dual,
      outline_from_line: payload.children_outline_from_line!,
      doc_version: first.envelope.doc_version!,
    });
    expect(outline.envelope.error).toBeUndefined();
  });
});
