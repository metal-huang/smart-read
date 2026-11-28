/** SectionReader 单测：depth 组装边界、预算截断、content_offset 续读闭环、代理对切点。 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections, type IndexedNode } from "../../src/pipeline/sectionIndexer.js";
import { sliceLines } from "../../src/util/text/sliceLines.js";
import { readPreamble, readSection, truncateAtBudget } from "../../src/pipeline/sectionReader.js";
import { CONFIG } from "../../src/config.js";

const SOURCE = `# 根节
根节直接内容第一段。

根节直接内容第二段。

## 子节一
子节一的内容。

### 孙节一
孙节一的内容。

## 子节二
子节二的内容。
`;

function setup(source: string) {
  const parse = parseStructure(source);
  const { roots, index } = indexSections(parse);
  return { parse, roots, index, lineStarts: buildLineStarts(source) };
}

describe("depth 组装", () => {
  it("depth=0 仅含标题下直接内容，不含子节", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    const { payload } = readSection(node, index, SOURCE, lineStarts, 0, undefined);
    expect(payload.content).toContain("根节直接内容第二段");
    expect(payload.content).not.toContain("子节一的内容");
    expect(payload.depth_applied).toBe(0);
    expect(payload.truncated).toBe(false);
    expect(payload.next_content_offset).toBeNull();
  });

  it("depth=1 含一级子节直接内容，不含二级（孙节）", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    const { payload } = readSection(node, index, SOURCE, lineStarts, 1, undefined);
    expect(payload.content).toContain("子节一的内容");
    expect(payload.content).toContain("子节二的内容");
    expect(payload.content).not.toContain("孙节一的内容");
    expect(payload.children.every((c) => !c.omitted)).toBe(true);
  });

  it("depth=0 时 children 全部 omitted=true，可单独下钻", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    const { payload } = readSection(node, index, SOURCE, lineStarts, 0, undefined);
    expect(payload.children.map((c) => c.omitted)).toEqual([true, true]);
  });

  it("breadcrumb 给父与同级邻位的可抄定位凭据（裁定 25：{line, upto, title}，不再是 section_id）", () => {
    const { index, lineStarts } = setup(SOURCE);
    const child = index.get("s-根节--子节一")!;
    const { payload } = readSection(child, index, SOURCE, lineStarts, 0, undefined);
    expect(payload.breadcrumb).toEqual({
      parent: { line: 1, upto: 14, title: "根节" },
      next: { line: 12, upto: 14, title: "子节二" },
      siblings_total: 1,
    });
    expect(payload.section_path).toBe("根节 > 子节一");
    const second = readSection(index.get("s-根节--子节二")!, index, SOURCE, lineStarts, 0, undefined).payload;
    expect(second.breadcrumb).toEqual({
      parent: { line: 1, upto: 14, title: "根节" },
      prev: { line: 6, upto: 11, title: "子节一" },
      siblings_total: 1,
    });
  });
});

describe("E 组：同级邻位与兄弟规模无关（设计 §7.1）", () => {
  /** 300 个同级节：全量 siblings 时代这条响应要为 299 个 id 付 token */
  const wide = `# 宽节\n\n${Array.from({ length: 300 }, (_, i) => `## 节${i}\n\n第 ${i} 节正文。\n`).join("\n")}`;

  it("breadcrumb 字段数恒定，且不随同级节数增长", () => {
    const { index, lineStarts } = setup(wide);
    const node = index.get("s-宽节--节150")!;
    const { payload } = readSection(node, index, wide, lineStarts, 0, undefined);
    expect(Object.keys(payload.breadcrumb)).toHaveLength(4);
    expect(payload.breadcrumb.siblings_total).toBe(299);
    // 2026-09-27 裁定 25 重标：id 串换成 {line, upto, title} 定位凭据，实测 159 字符（旧 id 形态阈值 120）
    expect(JSON.stringify(payload.breadcrumb).length).toBeLessThan(200);
  });

  it("邻位定位凭据可抄回：prev/next 的行号区间就落在相邻兄弟节上（裁定 25）", () => {
    const { index, lineStarts } = setup(wide);
    const self = index.get("s-宽节--节150")!;
    const { payload } = readSection(self, index, wide, lineStarts, 0, undefined);
    // 定位凭据不含 id——消费侧拿 line 去对目录行（这里用索引反查模拟"抄回定位"）
    const atLine = (line: number): IndexedNode => Array.from(index.values()).find((n) => n.lineRange[0] === line)!;
    const prev = atLine(payload.breadcrumb.prev!.line);
    const next = atLine(payload.breadcrumb.next!.line);
    expect([prev.id, next.id]).toEqual(["s-宽节--节149", "s-宽节--节151"]);
    expect(payload.breadcrumb.prev!.title).toBe("节149"); // 纯标题文本，不带 ATX 井号
    expect(payload.breadcrumb.prev!.upto).toBe(prev.lineRange[1]); // line/upto 与目录尾注 {起-止} 同源
    expect(readSection(prev, index, wide, lineStarts, 0, undefined).payload.breadcrumb.next!.line).toBe(
      self.lineRange[0],
    );
    expect(readSection(next, index, wide, lineStarts, 0, undefined).payload.breadcrumb.prev!.line).toBe(
      self.lineRange[0],
    );
  });

  it("整节响应体不再随同级数放大（旧口径 2158 token 读 13 字符）", () => {
    const { index, lineStarts } = setup(wide);
    const small = readSection(index.get("s-宽节--节7")!, index, wide, lineStarts, 0, undefined).payload;
    const body = JSON.stringify(small);
    // 兄弟 299 个，但响应体只由"正文 + 常数级导航"决定（旧口径 200 折算 token ≈ 600 字节，E1 起字节同尺）
    expect(Buffer.byteLength(body, "utf8")).toBeLessThan(600);
  });
});

describe("预算截断与续读闭环", () => {
  // 单节体量远超 18000 字节 / 6000 码元双闸（sectionByteBudget）：每段带独立编号避免内容重复，
  // 200 段中文（约 9400 码元 / 28000 字节）两口径都超预算
  const para = "这是一段用于撑大篇幅的测试文本，包含足够多的中文常用字，以便触发单节字节预算截断逻辑，编号";
  const giantSource = `# 巨型节\n\n${Array.from({ length: 200 }, (_, i) => `${para}${i}。`).join("\n\n")}\n`;

  it("超过 sectionByteBudget → truncated=true 且在段落边界收尾", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const { payload } = readSection(node, index, giantSource, lineStarts, 0, undefined);
    expect(payload.truncated).toBe(true);
    expect(payload.content_bytes).toBeLessThanOrEqual(CONFIG.sectionByteBudget + 150); // 段落边界回退留余量
    expect(payload.next_content_offset).not.toBeNull();
    expect(payload.remaining_bytes).toBeGreaterThan(0);
  });

  it("CRLF 文档：段间隔 \\r\\n\\r\\n 同样被识别，截断在段落边界收尾（2026-10-06 P0-3 修复）", () => {
    const crlfSource = giantSource.replace(/\n/g, "\r\n");
    const { index, lineStarts } = setup(crlfSource);
    const node = index.get("s-巨型节")!;
    const { payload } = readSection(node, index, crlfSource, lineStarts, 0, undefined);
    expect(payload.truncated).toBe(true);
    // 段落边界收尾 ⇒ 交付内容以完整段间隔 \r\n\r\n 结尾（硬切退路的截点不会恰好落在这里）
    expect(payload.content.endsWith("\r\n\r\n")).toBe(true);
    // 段首回退同根：续读从段落边界之后起，拼接无丢无重
    const expected = sliceLines(crlfSource, lineStarts, node.lineRange[0], node.meta.directEndLine);
    let offset: number | undefined = undefined;
    let assembled = "";
    let guard = 0;
    for (;;) {
      const { payload: hop } = readSection(node, index, crlfSource, lineStarts, 0, offset);
      assembled += hop.content;
      if (!hop.truncated) break;
      offset = hop.next_content_offset!;
      if (++guard > 100) throw new Error("续读未收敛");
    }
    expect(assembled).toBe(expected);
  });

  it("用 next_content_offset 循环续读至 EOF，拼接结果与节完整原文全等（无丢失、无重复）", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const expected = sliceLines(giantSource, lineStarts, node.lineRange[0], node.meta.directEndLine);
    let offset: number | undefined = undefined;
    let assembled = "";
    let guard = 0;
    for (;;) {
      const { payload } = readSection(node, index, giantSource, lineStarts, 0, offset);
      assembled += payload.content;
      if (!payload.truncated) break;
      offset = payload.next_content_offset!;
      if (++guard > 100) throw new Error("续读未收敛");
    }
    expect(assembled).toBe(expected);
  });

  it("offset 恰等于 content 长度 → 空内容 + 已到末尾提示，不报错", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const full = sliceLines(giantSource, lineStarts, node.lineRange[0], node.meta.directEndLine);
    const { payload, notices } = readSection(node, index, giantSource, lineStarts, 0, full.length);
    expect(payload.content).toBe("");
    expect(payload.truncated).toBe(false);
    expect(notices.join()).toContain("Already at the end of this section");
  });

  it("offset 超长 → 空内容 + notice，不抛错", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    const { payload, notices } = readSection(node, index, SOURCE, lineStarts, 0, 9999);
    expect(payload.content).toBe("");
    expect(notices.join()).toContain("Already at the end of this section");
  });

  it("续读切进子节之后：起点在截点之前的子节 omitted=true（头侧判定，2026-10-04 P4 审查补测）", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    // 小文档 depth=1 不截断：content 就是组装全文，直接在上面定位子节一的位置
    const full = readSection(node, index, SOURCE, lineStarts, 1, undefined).payload.content;
    const offset = full.indexOf("## 子节一") + 3; // 落在子节一片段内部、起点之后
    const { payload } = readSection(node, index, SOURCE, lineStarts, 1, offset);
    expect(payload.truncated).toBe(false);
    expect(payload.content).not.toContain("根节直接内容");
    expect(payload.content).toContain("子节二的内容");
    // 子节一的起点在截点之前（它的头这次没给）→ omitted；子节二完整交付 → 不 omitted
    const byTitle = new Map(payload.children.map((c) => [c.title, c.omitted]));
    expect(byTitle.get("## 子节一")).toBe(true);
    expect(byTitle.get("## 子节二")).toBe(false);
  });
});

describe("字节账本自洽（设计 §3.2-4/5 减法；E1 起字节精确计量，账本应恒等而非近似）", () => {
  const para = "这是一段用于撑大篇幅的测试文本，包含足够多的中文常用字，以便触发单节字节预算截断逻辑，编号";
  const giantSource = `# 巨型节\n\n${Array.from({ length: 400 }, (_, i) => `${para}${i}。`).join("\n\n")}\n`;

  function expectPagedByteAccounting(
    full: string,
    read: (offset: number | undefined) => ReturnType<typeof readSection>,
  ) {
    let offset: number | undefined = undefined;
    let assembled = "";
    let deliveredBytes = 0;
    let hops = 0;
    for (;;) {
      const { payload } = read(offset);
      assembled += payload.content;
      deliveredBytes += payload.content_bytes;
      expect(payload.content_bytes).toBe(Buffer.byteLength(payload.content, "utf8"));
      expect(payload.remaining_bytes).toBe(
        Buffer.byteLength(full.slice(payload.next_content_offset ?? full.length), "utf8"),
      );
      hops++;
      if (!payload.truncated) {
        expect(payload.next_content_offset).toBeNull();
        expect(payload.remaining_bytes).toBe(0);
        break;
      }
      offset = payload.next_content_offset!;
      if (hops > 100) throw new Error("续读未收敛");
    }
    expect(assembled).toBe(full);
    expect(deliveredBytes).toBe(Buffer.byteLength(full, "utf8"));
    expect(hops).toBeGreaterThan(1);
  }

  it("多字节逐页：每页 remaining_bytes 精确等于 next 后缀的 UTF-8 字节数", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const full = sliceLines(giantSource, lineStarts, node.lineRange[0], node.meta.directEndLine);
    expectPagedByteAccounting(full, (offset) => readSection(node, index, giantSource, lineStarts, 0, offset));
  });

  it("depth 展开后的多字节逐页账目同样精确", () => {
    const source = `${giantSource}\n## 子节\n子节内容。\n`;
    const { index, lineStarts } = setup(source);
    const node = index.get("s-巨型节")!;
    const child = index.get("s-巨型节--子节")!;
    const full = `${sliceLines(source, lineStarts, node.lineRange[0], node.meta.directEndLine)}\n${sliceLines(source, lineStarts, child.lineRange[0], child.meta.directEndLine)}`;
    expectPagedByteAccounting(full, (offset) => readSection(node, index, source, lineStarts, 1, offset));
  });

  it("文头零散行多字节逐页账目同样精确", () => {
    const source = giantSource.slice(giantSource.indexOf("\n\n") + 2);
    const { lineStarts } = setup(source);
    const endLine = source.split("\n").length - 1;
    const full = sliceLines(source, lineStarts, 1, endLine);
    expectPagedByteAccounting(full, (offset) => readPreamble(source, lineStarts, endLine, offset));
  });

  it("多字节硬切路径的逐页交付与剩余字节账目精确", () => {
    const source = `# 硬切\n${"🚀".repeat(6000)}\n`;
    const { index, lineStarts } = setup(source);
    const node = index.get("s-硬切")!;
    const full = sliceLines(source, lineStarts, node.lineRange[0], node.meta.directEndLine);
    expectPagedByteAccounting(full, (offset) => readSection(node, index, source, lineStarts, 0, offset));
  });
});

describe("代理对（码点对齐）", () => {
  it("硬切落在 emoji 中间 → 前进对齐，返回串不含孤立代理项，续读可拼接", () => {
    const text = "🚀".repeat(200); // 无 \n\n，强制硬切路径
    const r = truncateAtBudget(text, 0, { maxBytes: 1, maxCodepoints: 1 });
    expect(r.truncated).toBe(true);
    const last = r.content.charCodeAt(r.content.length - 1);
    // 末 code unit 不是孤立的高代理项
    expect(last < 0xd800 || last > 0xdbff).toBe(true);
    const rest = truncateAtBudget(text, r.deliveredEnd, { maxBytes: 1, maxCodepoints: 1 });
    expect(text.slice(0, r.deliveredEnd) + text.slice(r.deliveredEnd, r.deliveredEnd + rest.deliveredEnd)).toBe(
      text.slice(0, r.deliveredEnd + rest.deliveredEnd),
    );
  });
});
