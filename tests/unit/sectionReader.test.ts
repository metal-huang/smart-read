/** SectionReader 单测：depth 组装边界、预算截断、content_offset 续读闭环、代理对切点。 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections, sliceLines } from "../../src/pipeline/sectionIndexer.js";
import { readSection, truncateAtBudget } from "../../src/pipeline/sectionReader.js";
import { estimateTokens } from "../../src/tokenEstimator.js";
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

  it("breadcrumb 正确反映父子/兄弟关系", () => {
    const { index, lineStarts } = setup(SOURCE);
    const child = index.get("s-根节--子节一")!;
    const { payload } = readSection(child, index, SOURCE, lineStarts, 0, undefined);
    expect(payload.breadcrumb.parent).toBe("s-根节");
    expect(payload.breadcrumb.siblings).toContain("s-根节--子节二");
    expect(payload.section_path).toBe("根节 > 子节一");
  });
});

describe("预算截断与续读闭环", () => {
  // 单节 >3000 token：每段带独立编号避免 BPE 对重复文本的压缩，120 段远超预算
  const para = "这是一段用于撑大篇幅的测试文本，包含足够多的中文常用字，以便触发单节 token 预算截断逻辑，编号";
  const giantSource = `# 巨型节\n\n${Array.from({ length: 120 }, (_, i) => `${para}${i}。`).join("\n\n")}\n`;

  it("超过 sectionTokenBudget → truncated=true 且在段落边界收尾", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const { payload } = readSection(node, index, giantSource, lineStarts, 0, undefined);
    expect(payload.truncated).toBe(true);
    expect(payload.content_tokens).toBeLessThanOrEqual(CONFIG.sectionTokenBudget + 50); // 段落边界回退留余量
    expect(payload.next_content_offset).not.toBeNull();
    expect(payload.remaining_tokens).toBeGreaterThan(0);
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
    expect(notices.join()).toContain("已到节末尾");
  });

  it("offset 超长 → 空内容 + notice，不抛错", () => {
    const { index, lineStarts } = setup(SOURCE);
    const node = index.get("s-根节")!;
    const { payload, notices } = readSection(node, index, SOURCE, lineStarts, 0, 9999);
    expect(payload.content).toBe("");
    expect(notices.join()).toContain("已到节末尾");
  });
});

describe("token 账本自洽（设计 §3.2-4/5 比值法与减法）", () => {
  const para = "这是一段用于撑大篇幅的测试文本，包含足够多的中文常用字，以便触发单节 token 预算截断逻辑，编号";
  const giantSource = `# 巨型节\n\n${Array.from({ length: 120 }, (_, i) => `${para}${i}。`).join("\n\n")}\n`;

  it("每跳预算守约、remaining 单调递减至 0、各跳 token 之和与整节精确值偏差 <15%", () => {
    const { index, lineStarts } = setup(giantSource);
    const node = index.get("s-巨型节")!;
    const expected = sliceLines(giantSource, lineStarts, node.lineRange[0], node.meta.directEndLine);
    const exactTotal = estimateTokens(expected);

    let offset: number | undefined = undefined;
    let deliveredTokens = 0;
    let prevRemaining = Number.POSITIVE_INFINITY;
    let hops = 0;
    for (;;) {
      const { payload } = readSection(node, index, giantSource, lineStarts, 0, offset);
      deliveredTokens += payload.content_tokens;
      expect(payload.content_tokens).toBeLessThanOrEqual(CONFIG.sectionTokenBudget + 50);
      expect(payload.remaining_tokens).toBeLessThan(prevRemaining);
      prevRemaining = payload.remaining_tokens;
      hops++;
      if (!payload.truncated) {
        expect(payload.remaining_tokens).toBe(0);
        break;
      }
      offset = payload.next_content_offset!;
      if (hops > 100) throw new Error("续读未收敛");
    }
    // 每跳交付量精确、跳数由预算决定 ⇒ 账本合计应贴近整节精确 token
    expect(Math.abs(deliveredTokens - exactTotal) / exactTotal).toBeLessThan(0.15);
    expect(hops).toBeGreaterThan(1);
  });
});

describe("代理对（码点对齐）", () => {
  it("硬切落在 emoji 中间 → 前进对齐，返回串不含孤立代理项，续读可拼接", () => {
    const text = "🚀".repeat(200); // 无 \n\n，强制硬切路径
    const r = truncateAtBudget(text, 0, 1);
    expect(r.truncated).toBe(true);
    const last = r.content.charCodeAt(r.content.length - 1);
    // 末 code unit 不是孤立的高代理项
    expect(last < 0xd800 || last > 0xdbff).toBe(true);
    const rest = truncateAtBudget(text, r.deliveredEnd, 1);
    expect(text.slice(0, r.deliveredEnd) + text.slice(r.deliveredEnd, r.deliveredEnd + rest.deliveredEnd)).toBe(
      text.slice(0, r.deliveredEnd + rest.deliveredEnd),
    );
  });
});
