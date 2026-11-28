/**
 * 降级分段单测（设计 M2.5 §5.2）：按预算累加封组、绝不在块内部切、分隔线随组走、
 * chunk id 的序位性质（前文变化 ⇒ 后续组边界允许漂移，反向断言钉住这是已知行为）。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { sliceLines } from "../../src/util/text/sliceLines.js";
import { CONFIG } from "../../src/config.js";
import type { BlockSpan, Span } from "../../src/pipeline/structureParser.js";

const BUDGET = CONFIG.degradedChunkByteBudget;
/** 一个 100 汉字段落的 UTF-8 字节数恰为 300（中文恒 3 字节/字），据此反推「几块塞满一组」 */
const PARA_BYTES = Buffer.byteLength("文".repeat(100), "utf8");
const PARAS_PER_GROUP = Math.floor(BUDGET / PARA_BYTES);

/** 段落序 → 单行段落组成的文档（段落 i 落在第 2i+1 行，块与块之间只隔一个空行） */
const prose = (chars: number, count: number, ch = "文") =>
  Array.from({ length: count }, () => ch.repeat(chars)).join("\n\n");

function indexed(src: string) {
  const parse = parseStructure(src);
  const { roots, structureLevel } = indexSections(parse);
  const starts = buildLineStarts(src);
  const ranges = roots.map((n) => n.lineRange);
  /** 组内成员块（分隔线成本按 0 计，单独剔除） */
  const members = (r: [number, number]) =>
    parse.blocks.filter((b) => b.startLine >= r[0] && b.endLine <= r[1] && !b.thematicBreak);
  const memberCost = (r: [number, number]) =>
    members(r).reduce((sum, b) => sum + Buffer.byteLength(sliceLines(src, starts, b.startLine, b.endLine), "utf8"), 0);
  return { parse, roots, structureLevel, ranges, members, memberCost, starts, src };
}

/** 不变式：所有根级块被组覆盖，块内不被切开，组之间不重叠且按文档序 */
function expectCoversAllBlocks(t: ReturnType<typeof indexed>): void {
  for (const block of t.parse.blocks) {
    const owners = t.ranges.filter((r) => block.startLine >= r[0] && block.endLine <= r[1]);
    expect(owners).toHaveLength(1);
  }
  for (let i = 1; i < t.ranges.length; i++) {
    expect(t.ranges[i - 1]![1]).toBeLessThan(t.ranges[i]![0]);
  }
  const last = t.ranges[t.ranges.length - 1];
  const lastBlock = t.parse.blocks[t.parse.blocks.length - 1];
  if (last && lastBlock) expect(last[1]).toBeGreaterThanOrEqual(lastBlock.endLine);
}

describe("降级分段：按预算累加封组", () => {
  it("覆盖全部根级块、块内不切、组间不重叠（反模式 4）", () => {
    const t = indexed(prose(100, PARAS_PER_GROUP * 3 + 1));
    expect(t.structureLevel).toBe("paragraphs");
    expect(t.ranges.length).toBeGreaterThan(1);
    expectCoversAllBlocks(t);
  });

  it("每组成本不越预算，且已尽-maximal：下一组首块并进来就会越线", () => {
    const t = indexed(prose(100, PARAS_PER_GROUP * 3 + 2));
    t.ranges.forEach((r, i) => {
      const cost = t.memberCost(r);
      if (t.members(r).length > 1) expect(cost).toBeLessThanOrEqual(BUDGET); // 单块超预算时才允许越线
      const next = t.ranges[i + 1];
      if (!next) return;
      const nextFirst = t.members(next)[0];
      expect(nextFirst).toBeDefined();
      expect(
        cost + Buffer.byteLength(sliceLines(t.src, t.starts, nextFirst!.startLine, nextFirst!.endLine), "utf8"),
      ).toBeGreaterThan(BUDGET);
    });
  });

  it("短文档一组建完：不再按段落切碎", () => {
    const t = indexed(prose(100, PARAS_PER_GROUP)); // 恰好塞满一组，不该裂成两组
    expect(t.ranges).toHaveLength(1);
    expect(t.ranges[0]).toEqual([1, 2 * PARAS_PER_GROUP - 1]);
  });

  it("自身超预算的块独占一组，前块不与之合并、后块另起一组", () => {
    const big = "文".repeat(Math.ceil((BUDGET * 2) / 3)); // 单块成本 = 2×预算（UTF-8 中文恒 3 字节/字）
    const src = `${prose(100, 1)}\n\n${big}\n\n${prose(100, 1)}`;
    const t = indexed(src);
    expect(t.ranges).toHaveLength(3);
    expect(t.members(t.ranges[1]!)).toHaveLength(1);
    expect(t.memberCost(t.ranges[1]!)).toBeGreaterThan(BUDGET);
    expectCoversAllBlocks(t);
  });

  it("超预算的代码块独占一组且逐行完整（整块搬运，绝不切 fenced 块）", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const src = `${prose(100, 2)}\n\n\`\`\`ts\n${lines}\n\`\`\`\n\n${prose(100, 2)}`;
    const t = indexed(src);
    expectCoversAllBlocks(t);
    const code = t.parse.blocks.find((b) => !b.thematicBreak && b.endLine - b.startLine > 100);
    expect(code).toBeDefined();
    const owner = t.ranges.find((r) => code!.startLine >= r[0] && code!.endLine <= r[1])!;
    expect(t.members(owner)).toHaveLength(1); // 独占
    expect(sliceLines(t.src, t.starts, owner[0], owner[1]).startsWith("```ts")).toBe(true);
  });

  it("同一输入两次索引 → 组边界全等（无状态、确定性）", () => {
    const src = prose(100, PARAS_PER_GROUP * 2 + 3);
    expect(indexed(src).ranges).toEqual(indexed(src).ranges);
  });
});

describe("降级分段：分隔线随组走（设计 §5.2-3）", () => {
  const breaks = (src: string): BlockSpan[] => parseStructure(src).blocks.filter((b) => b.thematicBreak);

  /** 任意组的正文剥掉分隔线与空白后必须非空：空洞 chunk 是本次要修掉的缺陷 */
  const expectNoHollowGroup = (t: ReturnType<typeof indexed>): void => {
    for (const r of t.ranges) {
      const body = sliceLines(t.src, t.starts, r[0], r[1])
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !/^-{3,}$/.test(l));
      expect(body.length).toBeGreaterThan(0);
    }
  };

  it("封组边界正后方的分隔线并入上一组，组数不增", () => {
    const src = `${prose(100, PARAS_PER_GROUP)}\n\n---\n\n${prose(100, 1)}`;
    const t = indexed(src);
    expect(breaks(src)).toHaveLength(1);
    expect(t.ranges).toHaveLength(2);
    expect(t.ranges[0]![1]).toBe(breaks(src)[0]!.endLine); // 分隔线归上一组尾部
    expectCoversAllBlocks(t);
    expectNoHollowGroup(t);
  });

  it("文档以分隔线开头 → 与后续内容同组，不独占", () => {
    const src = `---\n\n${prose(100, 2)}`;
    const t = indexed(src);
    expect(t.ranges).toHaveLength(1);
    expect(t.ranges[0]).toEqual([1, src.split("\n").length]);
    expectNoHollowGroup(t);
  });

  it("连续分隔线不成组；整篇只有分隔线时收成一个组而非三个空洞", () => {
    const only = indexed("---\n\n---\n\n---");
    expect(only.ranges).toHaveLength(1);

    const mid = indexed(`${prose(100, 2)}\n\n---\n\n---\n\n${prose(100, 2)}`);
    expectCoversAllBlocks(mid);
    expectNoHollowGroup(mid);
    expect(mid.ranges).toHaveLength(1); // 两组之间不封：内容不足预算
  });

  it("分隔线密集的长文档：组数仍受预算量级约束（不回到一段一 chunk）", () => {
    const src = Array.from({ length: PARAS_PER_GROUP * 4 }, () => `${prose(100, 1)}\n\n---`).join("\n\n");
    const t = indexed(src);
    expectCoversAllBlocks(t);
    expectNoHollowGroup(t);
    expect(t.ranges.length).toBeLessThan(parseStructure(src).blocks.length / 3);
  });
});

describe("降级分段：chunk id 是序位型（设计 §5.2-4）", () => {
  it("反向断言：前文加长改变累加，后续块的整体编号允许漂移", () => {
    const before = indexed(prose(100, PARAS_PER_GROUP * 3));
    // 首段从 100 字加到 200 字（成本 +300 字节）⇒ 第一组少装一块 ⇒ 其后所有组的边界前移
    const after = indexed(`${"文".repeat(200)}\n\n${prose(100, PARAS_PER_GROUP * 3 - 1)}`);
    const secondGroupLastLine = before.ranges[1]![1]; // 第二组末块的行
    const id = (t: ReturnType<typeof indexed>, line: number): string | undefined =>
      t.roots.find((n) => line >= n.lineRange[0] && line <= n.lineRange[1])?.id;
    expect(id(before, secondGroupLastLine)).toBe("chunk-2");
    expect(id(after, secondGroupLastLine)).not.toBe("chunk-2");
  });

  it("文件不变期间稳定：同内容同 id（缓存命中即同一序列）", () => {
    const src = prose(100, PARAS_PER_GROUP * 2);
    expect(indexed(src).roots.map((n) => n.id)).toEqual(indexed(src).roots.map((n) => n.id));
  });

  it("组区间可无重叠拼接，行范围覆盖全文正文", () => {
    const src = prose(100, PARAS_PER_GROUP * 2 + 1);
    const t = indexed(src);
    const spans: Span[] = t.ranges.map(([s, e]) => ({ startLine: s, endLine: e }));
    expect(spans[0]!.startLine).toBe(1);
    expect(spans[spans.length - 1]!.endLine).toBe(src.split("\n").length);
  });
});
