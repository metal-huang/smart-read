/**
 * 台账 P1-11（2026-10-08 立案，2026-10-09 修）：section 响应的标题类元数据此前零预算——
 * node.title = 标题行原文（长度只受文件上限约束），children[].title / section_path / breadcrumb title
 * 原文直出。1 父节 + 10 个 6000 码位标题行子节的
 * 合法文档上，section(section_line=1, depth=1) 真实 server 往返响应实测 361,263 字节
 * （40 KB 闸的 8.8 倍；台账复审记录为 379,590 字节，同量级，差异在填充字符）。
 * 修复后同用例实测 11,261 字节（0.3× 闸）。本文件把复现固化为回归钉。
 *
 * 2026-11-27（DESIGN 去掉wire上的section_id）：`section_id` 已不再回带，原先钉它的两条断言
 * （children[].section_id 长度上限、跨响应 id 相等）改为断言该字段不存在 + 用 line/标题定位回读。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import type { Envelope, ToolName } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/section-meta-budget/", import.meta.url));
const DOC = join(TMP, "giant-headings.md");

/** 标题行恰 6000 码位（## 前缀 + 填充），与台账复现同形 */
const giantHeading = (i: number): string => {
  const base = `## ${"子节超长标题".repeat(900)}编号${i}`;
  const chars = [...base];
  return chars.length >= 6000 ? chars.slice(0, 6000).join("") : base + "长".repeat(6000 - chars.length);
};

interface SectionPayload {
  line_range: [number, number];
  section_path: string | null;
  children: Array<{ line: number; title: string; size_bytes: number; omitted: boolean }>;
  breadcrumb: {
    parent?: { line: number; upto: number; title: string };
    prev?: { line: number; upto: number; title: string };
    next?: { line: number; upto: number; title: string };
    siblings_total: number;
  };
}

let client: Client;
let docVersion: string;

async function callTool(name: ToolName, args: Record<string, unknown>): Promise<{ envelope: Envelope; bytes: number }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return { envelope: JSON.parse(text) as Envelope, bytes: Buffer.byteLength(text, "utf8") };
}

const section = (args: Record<string, unknown>) =>
  callTool("smart_read_section", { path: DOC, doc_version: docVersion, ...args });

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  const parts = ["# 父节\n"];
  for (let i = 0; i < 10; i++) parts.push(`${giantHeading(i)}\n\n第 ${i} 个子节的正文。\n`);
  // 子节 0 下再挂一节三级长标题，覆盖 section_path 的多组件链
  parts[1] = `${giantHeading(0)}\n\n${giantHeading(0).replace("## ", "### ")}\n\n孙节正文。\n`;
  writeFileSync(DOC, parts.join("\n"), "utf8");

  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  client = new Client({ name: "p1-11", version: "0.0.1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const ov = await callTool("smart_read_outline", { path: DOC });
  docVersion = ov.envelope.doc_version!;
});

describe("台账 P1-11 复现固化：10×6000 码位标题文档的 section 响应有硬上限", () => {
  it("section(line=1, depth=1) 整次响应 ≤ 40 KB 闸，标题类元数据截断且标记可见", async () => {
    const { envelope, bytes } = await section({ section_line: 1, depth: 1 });
    expect(envelope.error).toBeUndefined();
    // 修复前同用例实测 361,263 字节（8.8× 闸）；上限钉在全仓同一把「整次响应 40 KB」尺上
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);

    const payload = envelope.payload as SectionPayload;
    expect(
      envelope.notices?.some(
        (n) =>
          n.includes("Section title metadata was truncated") &&
          n.includes(`${CONFIG.sectionMetaTitleChars} code points`) &&
          n.includes("children") &&
          n.includes("breadcrumb") &&
          n.includes("section_path"),
      ),
    ).toBe(true);
    expect(
      envelope.notices?.some(
        (n) =>
          n.includes(`${CONFIG.sectionMetaTitleChars} code points`) &&
          n.includes(`full section_path is limited to ${CONFIG.sectionPathMaxChars} code points`),
      ),
    ).toBe(true);
    expect(payload.children).toHaveLength(10);
    // 2026-11-27：children 条目不再带 section_id（它曾以 18 KB/条的 slug 占掉响应一半）
    expect(payload.children.every((child) => !("section_id" in child))).toBe(true);
    const markMax = [...`...(over ${CONFIG.sectionMetaTitleChars} code points; truncated)`].length;
    for (const child of payload.children) {
      const titleChars = [...child.title].length;
      // 标题行 6000 码位 → 截到 200 码位 + 可见标记，绝不原文直出
      expect(titleChars).toBeLessThanOrEqual(CONFIG.sectionMetaTitleChars + markMax);
      expect(child.title.endsWith(`...(over ${CONFIG.sectionMetaTitleChars} code points; truncated)`)).toBe(true);
    }
  });

  it("孙节的 section_path 组件与整链双闸：各组件截断带标记，整链不超 sectionPathMaxChars", async () => {
    const { envelope } = await section({ section_line: 1, depth: 1 });
    const child0 = (envelope.payload as SectionPayload).children[0];
    const nested = await section({ section_line: child0.line, depth: 1 });
    const grand = (nested.envelope.payload as SectionPayload).children[0];
    const { envelope: leaf } = await section({ section_line: grand.line, depth: 0 });
    const payload = leaf.payload as SectionPayload;
    const path = payload.section_path!;
    expect(path).toContain("父节");
    const markMax = [...`...(over ${CONFIG.sectionPathMaxChars} code points; truncated)`].length;
    expect([...path].length).toBeLessThanOrEqual(CONFIG.sectionPathMaxChars + markMax);
    for (const seg of path.split(" > ")) {
      expect([...seg].length).toBeLessThanOrEqual(
        CONFIG.sectionMetaTitleChars + [...`...(over ${CONFIG.sectionMetaTitleChars} code points; truncated)`].length,
      );
    }
    expect(path.endsWith("code points; truncated)")).toBe(true); // 长标题组件的截断标记在链上可见
    // breadcrumb.parent 同样过闸（纯标题文本、不带井号）
    expect(payload.breadcrumb.parent!.title.startsWith("##")).toBe(false);
    expect(payload.breadcrumb.parent!.title.endsWith("code points; truncated)")).toBe(true);
  });
});

describe("截断后的元数据回传定位不破（headingForms 剥同族标记 + 前缀匹配 + line 消歧）", () => {
  it("children[].title（带 ## 与截断标记）原样抄回 heading，配同行号精确定位到该子节", async () => {
    const { envelope } = await section({ section_line: 1, depth: 1 });
    const children = (envelope.payload as SectionPayload).children;
    // 十个标题的前 200 码位完全相同（填充同字）——这是最坏情形：前缀匹配必多解，靠 line 严格消歧
    const target = children[2];
    const hit = await section({ heading: target.title, section_line: target.line });
    expect(hit.envelope.error).toBeUndefined();
    const payload = hit.envelope.payload as SectionPayload;
    expect(payload.line_range[0]).toBe(target.line);
    // 2026-11-27：不再有 section_id 可对账，改用同响应里的 line 交叉核对（行号本就是入口凭据）
    expect("section_id" in (payload as unknown as Record<string, unknown>)).toBe(false);
  });

  it("breadcrumb 定位凭据 title（纯文本 + 截断标记）抄回 heading 同样直达", async () => {
    const { envelope } = await section({ section_line: 1, depth: 1 });
    const children = (envelope.payload as SectionPayload).children;
    const middle = await section({ section_line: children[5].line, depth: 0 });
    const prev = (middle.envelope.payload as SectionPayload).breadcrumb.prev!;
    expect(prev.title.endsWith("code points; truncated)")).toBe(true);
    const hit = await section({ heading: prev.title, section_line: prev.line });
    expect(hit.envelope.error).toBeUndefined();
    expect((hit.envelope.payload as SectionPayload).line_range[0]).toBe(prev.line);
  });

  it("多解/查无失败响应包装里的候选标题与 requested 回声同样限长（旁路维度封死）", async () => {
    // 抄超长标题的前 100 码位当前缀：前缀匹配命中全部 10 节、无行号可消歧 → 候选清单失败响应包装
    const prefix = [..."子节超长标题".repeat(900)].slice(0, 100).join("");
    const { envelope, bytes } = await section({ heading: prefix });
    expect(envelope.error).toBeTruthy();
    expect(envelope.error).toContain("candidate sections");
    expect(bytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    expect(envelope.error).toContain("code points; truncated)"); // 候选清单里的长标题被截断且标记可见
    // requested 回声调用方入参，同样过闸（截断带标记）
    const requested = (envelope.payload as { requested: string }).requested;
    expect([...requested].length).toBeLessThanOrEqual(
      CONFIG.sectionMetaTitleChars + [...`...(over ${CONFIG.sectionMetaTitleChars} code points; truncated)`].length,
    );
  });
});

describe("正常标题文档回归不破", () => {
  it("短标题逐字保真：不截断、无标记，children/breadcrumb/section_path 与原文一致", async () => {
    const { envelope } = await section({ section_line: 1, depth: 1 });
    const child0 = (envelope.payload as SectionPayload).children[0];
    const nested = await section({ section_line: child0.line, depth: 1 });
    const grand = (nested.envelope.payload as SectionPayload).children[0];
    // 短标题路径：父节标题不含截断标记
    const leaf = await section({ section_line: grand.line, depth: 0 });
    expect((leaf.envelope.payload as SectionPayload).section_path!.startsWith("父节 > ")).toBe(true);

    // 另起一份全短标题文档，逐字核对
    const plain = join(TMP, "plain.md");
    writeFileSync(plain, "# 甲\n\n甲内容。\n\n## 甲一\n\n甲一内容。\n", "utf8");
    const ov = await callTool("smart_read_outline", { path: plain });
    const rs = await callTool("smart_read_section", {
      path: plain,
      section_line: 1,
      depth: 1,
      doc_version: ov.envelope.doc_version!,
    });
    const payload = rs.envelope.payload as SectionPayload;
    expect(rs.envelope.notices?.some((n) => n.includes("Section title metadata was truncated")) ?? false).toBe(false);
    expect(payload.section_path).toBe("甲");
    expect(payload.children[0].title).toBe("## 甲一"); // 带 ATX 井号、逐字
    const sub = await callTool("smart_read_section", {
      path: plain,
      section_line: payload.children[0].line,
      doc_version: ov.envelope.doc_version!,
    });
    const subPayload = sub.envelope.payload as SectionPayload;
    expect(subPayload.section_path).toBe("甲 > 甲一");
    expect(subPayload.breadcrumb.parent!.title).toBe("甲");
  });
});
