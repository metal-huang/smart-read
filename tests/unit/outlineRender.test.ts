/**
 * 大纲呈现与翻页单测（设计 M2.5 §4.2；裁定 7 翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动，
 * 2026-09-24 裁定 21/22 追加：正文首行开关两态、字节 + 行数双闸、游标就是行号、单行限长、尾注形状）。
 *
 * 断言纪律照 C 组：钉性质不钉快照——预算一改，"本窗越线了吗""拼接还完整吗"仍然成立，
 * 而"这窗几条"会碎。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { indexSections } from "../../src/pipeline/sectionIndexer.js";
import {
  LINE_TRUNC_MARK,
  capSectionChildren,
  outlineLine,
  paginateOutline,
  renderOutline,
  renderOutlineLines,
  stripPrintedOrdinal,
  stripTruncMark,
} from "../../src/pipeline/outlineRender.js";
import { truncateHeading } from "../../src/util/text/truncateHeading.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries } from "../../tools/csv.js";
import type { StructureScore } from "../../src/types.js";

/** 每节都带足够正文：全文字节撑得住大纲成本比，档位稳在 tree，折叠与翻页才是本用例的变量 */
const BODY = "\n正文若干段，用来把全文规模撑住，免得大纲成本比触发瘦身档位。\n\n".repeat(10);
const DEEP = `# A${BODY}## A1${BODY}### A11${BODY}#### A111${BODY}## A2${BODY}# B${BODY}`;
/** 同一棵标题树、正文削到一行：大纲成本必然贵过正文 → compact 档 */
const THIN = "# A\n\na\n\n## A1\n\na1\n\n### A11\n\na11\n\n#### A111\n\nx\n\n## A2\n\na2\n\n# B\n\nb\n";

const GOOD: StructureScore = {
  score: 0.8,
  metrics: { heading_density: 3, avg_paragraph_bytes: 80, lexical_cohesion: 0.2, top_term_dispersion: 0.4 },
  strategy_hint: "结构良好",
};
const POOR: StructureScore = { ...GOOD, score: 0.2 };

/** 呈现选项：开关两态是本文件的主变量之一，故每个用例都把它写明（默认态 = 关）。
 * firstLineChars 必传（2026-10-06 缺陷 1 修复：默认参数曾让"漏传"静默兜成 40） */
const FLC = CONFIG.outlineFirstLineChars;
const OFF = { degraded: false, firstLineInToc: false, firstLineChars: FLC };
const ON = { degraded: false, firstLineInToc: true, firstLineChars: FLC };
const UNLIMITED = { maxBytes: Number.MAX_SAFE_INTEGER, maxLines: Number.MAX_SAFE_INTEGER };

const rootsOf = (src: string) => indexSections(parseStructure(src)).roots;
type Entries = ReturnType<typeof renderOutline>["entries"];
const renderDeep = (score: StructureScore | undefined = GOOD, present = OFF) =>
  renderOutline(rootsOf(DEEP), score, Buffer.byteLength(DEEP, "utf8"), present);
/** 一个条目的渲染文本（开关开态下叶子条目是两行） */
const blockOf = (entry: Entries[number]): string => renderOutlineLines([entry], FLC);
/** 与生产同口径：大纲成本按**渲染出的行**算（裁定 22 之后是字节 + 行数，折算值只留给 compact 判据） */
const cost = (entries: Entries): number => entries.reduce((sum, e) => sum + Buffer.byteLength(blockOf(e), "utf8"), 0);
const wireBytes = (entries: Entries): number => Buffer.byteLength(renderOutlineLines(entries, FLC), "utf8");
const wireLines = (entries: Entries): number =>
  entries.length === 0 ? 0 : renderOutlineLines(entries, FLC).split("\n").length;

describe("render：折叠是纯变换", () => {
  it("高分 → 完整树按文档序展开（前序），form=tree 且条目数=节数", () => {
    const rendered = renderOutline(rootsOf(DEEP), GOOD, Buffer.byteLength(DEEP, "utf8"), OFF);
    expect(rendered.presentation).toEqual({ form: "tree", folded_below_level: null, encoding: "markdown" });
    expect(rendered.entries.map((e) => e.section_id)).toEqual([
      "s-a",
      "s-a--a1",
      "s-a--a1--a11",
      "s-a--a1--a11--a111",
      "s-a--a2",
      "s-b",
    ]);
    expect(rendered.entries.length).toBe(rendered.totalEntries);
  });

  it("低分不再触发折叠（2026-10-16 改判：评分降为实验性观察，折叠只看规模）", () => {
    const rendered = renderOutline(rootsOf(DEEP), POOR, Buffer.byteLength(DEEP, "utf8"), OFF);
    expect(rendered.presentation).toEqual({ form: "tree", folded_below_level: null, encoding: "markdown" });
    expect(rendered.entries.length).toBe(rendered.totalEntries);
  });

  it("同输入两次渲染序列全等（无状态、不改文档）", () => {
    const roots = rootsOf(DEEP);
    const totalBytes = Buffer.byteLength(DEEP, "utf8");
    expect(renderOutline(roots, POOR, totalBytes, OFF).entries).toEqual(
      renderOutline(roots, POOR, totalBytes, OFF).entries,
    );
  });

  it("降级段落组列表即 flattened，且没有折叠线", () => {
    const src = "第一段内容。\n\n第二段内容。\n";
    const rendered = renderOutline(rootsOf(src), POOR, Buffer.byteLength(src, "utf8"), {
      degraded: true,
      firstLineInToc: false,
      firstLineChars: FLC,
    });
    expect(rendered.presentation).toEqual({ form: "flattened", folded_below_level: null, encoding: "markdown" });
    expect(rendered.entries.length).toBeGreaterThan(0);
  });

  it("低分但本就浅于折叠线 → 无条目被丢，form 仍为 tree（form 说真话）", () => {
    const src = "# 甲\n\n内容。\n\n## 乙\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), POOR, Buffer.byteLength(src, "utf8"), OFF);
    expect(rendered.presentation.folded_below_level).toBeNull();
    expect(rendered.presentation.form).not.toBe("flattened");
  });
});

/** 每章三层：n 章 → 3n 条，用来精确卡在骨架折叠门槛两侧 */
const chapters = (n: number) =>
  Array.from({ length: n }, (_, i) => `# 第${i + 1}章${BODY}## ${i + 1}.1 节${BODY}### ${i + 1}.1.1 小节${BODY}`).join(
    "\n",
  );

describe("render：折叠的第二个触发面——大目录先给骨架（2026-09-22 裁定）", () => {
  it("条目数刚过门槛（81）→ 结构良好的文档也只给前两层，深层以 children_count 表意", () => {
    const src = chapters(27);
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    expect(rendered.totalEntries).toBe(81); // 全文节数不因折叠而改口
    expect(rendered.entries.length).toBe(54); // 只剩章 + 节
    expect(rendered.presentation.form).toBe("flattened");
    expect(rendered.presentation.folded_below_level).toBe(CONFIG.outlineFoldKeepLevels);
    expect(rendered.entries.every((e) => e.level <= CONFIG.outlineFoldKeepLevels)).toBe(true);
    expect(rendered.entries.at(-1)!.children_count).toBe(1); // 被折掉的第三层仍可从父节 depth=1 展开
  });

  it("门槛以下（78 条）三层全铺开——不为小目录动手脚", () => {
    const src = chapters(26);
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    expect(rendered.entries.length).toBe(78);
    expect(rendered.presentation.folded_below_level).toBeNull();
  });

  it("第三层超宽父节的全部直接子节例外保留，普通深层父节仍折叠", () => {
    const wideChildren = Array.from({ length: 51 }, (_, i) => `#### wide-child-${i}\n\nbody\n`);
    const fillers = Array.from({ length: 30 }, (_, i) => `# filler-${i}\n\nbody\n`);
    const src = [
      "# root\n\nbody\n",
      "## middle\n\nbody\n",
      "### narrow\n\nbody\n",
      "#### hidden-narrow-child\n\nbody\n",
      "### wide\n\nbody\n",
      ...wideChildren,
      ...fillers,
    ].join("\n");
    const roots = rootsOf(src);
    const wide = roots[0].children[0].children.find((node) => node.id.endsWith("--wide"))!;
    const rendered = renderOutline(roots, GOOD, Buffer.byteLength(src, "utf8"), OFF);
    const presented = new Set(rendered.entries.map((entry) => entry.section_id));

    expect(rendered.totalEntries).toBeGreaterThan(CONFIG.outlineSkeletonEntryThreshold);
    expect(rendered.presentation.folded_below_level).toBe(CONFIG.outlineFoldKeepLevels);
    expect(wide.children.every((child) => presented.has(child.id))).toBe(true);
    expect(presented.has("s-root--middle--narrow--hidden-narrow-child")).toBe(false);
  });

  it("降级模式永不按规模折叠（段落组本就是平铺，折无可折）", () => {
    const src = chapters(27);
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), {
      degraded: true,
      firstLineInToc: false,
      firstLineChars: FLC,
    });
    expect(rendered.entries.length).toBe(81);
    expect(rendered.presentation.folded_below_level).toBeNull();
  });

  it("折叠是纯变换：同输入的骨架序列逐条全等", () => {
    const roots = rootsOf(chapters(27));
    const totalBytes = Buffer.byteLength(chapters(27), "utf8");
    expect(renderOutline(roots, GOOD, totalBytes, OFF).entries).toEqual(
      renderOutline(roots, GOOD, totalBytes, OFF).entries,
    );
  });

  it("骨架折叠之后开关仍是零影响——折叠剩下的全是父节，没有叶子可追加", () => {
    const src = chapters(27);
    const roots = rootsOf(src);
    const totalBytes = Buffer.byteLength(src, "utf8");
    const foldedOff = renderOutline(roots, GOOD, totalBytes, OFF);
    const foldedOn = renderOutline(roots, GOOD, totalBytes, ON);
    expect(foldedOn.entries.every((e) => e.children_count > 0)).toBe(true);
    expect(wireLines(foldedOn.entries)).toBe(wireLines(foldedOff.entries)); // 行数一条不差
    expect(renderOutlineLines(foldedOn.entries, FLC)).toBe(renderOutlineLines(foldedOff.entries, FLC));
  });
});

describe("render：正文首行开关（裁定 21 两态）", () => {
  it("默认关 → 一行只有标题 + 尾注，整份目录不含第二个字段", () => {
    const rendered = renderDeep();
    expect(rendered.entries.every((e) => e.summary_preview === "")).toBe(true);
    const lines = renderOutlineLines(rendered.entries, FLC).split("\n");
    expect(lines).toHaveLength(rendered.entries.length);
  });

  it("打开 → 只有叶子节多一行；那行的 {N} 钉在源文件第 N 行（拿原文对，不拿条目字段自证）", () => {
    const rendered = renderDeep(GOOD, ON);
    const internal = rendered.entries.filter((e) => e.children_count > 0);
    const leaves = rendered.entries.filter((e) => e.children_count === 0);
    expect(internal.length).toBeGreaterThan(0);
    expect(leaves.length).toBeGreaterThan(0);
    expect(internal.every((e) => e.summary_preview === "")).toBe(true); // 有子节的节不给（裁定 12②沿用）
    expect(leaves.every((e) => e.summary_preview.length > 0)).toBe(true);
    expect(rendered.entries.every((e) => e.preview_line >= e.line_range[0])).toBe(true); // 那句在本节范围内
    const wire = renderOutlineLines(rendered.entries, FLC).split("\n");
    expect(wire).toHaveLength(rendered.entries.length + leaves.length);
    expect(wire.filter((l) => l.startsWith("- "))).toHaveLength(leaves.length);
    // 追加行断言的唯一真源是 DEEP 原文：标题行之后第一个非空行就是那句话，它的行号就是 {N}。
    // 期望串绝不从条目字段拼——preview_line / summary_preview 与被测渲染同出一条管线，实现错两处会一起错
    const srcLines = DEEP.split("\n");
    const clip = (text: string): string => {
      const chars = Array.from(text);
      return chars.length > CONFIG.outlineFirstLineChars
        ? `${chars.slice(0, CONFIG.outlineFirstLineChars).join("")}…`
        : text;
    };
    for (const leaf of leaves) {
      const headingAt = srcLines.findIndex((l) => l === leaf.title);
      expect(headingAt).toBeGreaterThanOrEqual(0);
      const bodyAt = srcLines.findIndex((l, i) => i > headingAt && l.trim().length > 0);
      expect(bodyAt).toBeGreaterThan(headingAt);
      expect(wire).toContain(`- ${clip(srcLines[bodyAt].trim())} {${bodyAt + 1}}`);
    }
  });

  it("那句话取前 40 字，超出加省略号（索引期存整句、渲染处才截）", () => {
    const long = `# 甲\n\n${"很长的正文首行".repeat(20)}\n`;
    const rendered = renderOutline(rootsOf(long), GOOD, Buffer.byteLength(long, "utf8"), ON);
    const row = renderOutlineLines(rendered.entries, FLC).split("\n")[1];
    const text = row.replace(/^- /, "").replace(/ \{\d+\}$/, "");
    expect(Array.from(text)).toHaveLength(CONFIG.outlineFirstLineChars + 1); // 40 字 + 省略号
    expect(text.endsWith("…")).toBe(true);
  });

  it("降级（无标题）文档的段落组列表也带这句（2026-09-24 补判③）", () => {
    const src = "第一段的第一句。\n\n第二段的第一句。\n";
    const roots = indexSections(parseStructure(src)).roots; // 无标题 → indexSections 走降级分段
    const rendered = renderOutline(roots, POOR, Buffer.byteLength(src, "utf8"), {
      degraded: true,
      firstLineInToc: true,
      firstLineChars: FLC,
    });
    const wire = renderOutlineLines(rendered.entries, FLC).split("\n");
    expect(wire).toHaveLength(rendered.entries.length * 2);
    expect(wire[1].startsWith("- 第一段的第一句。 {1}")).toBe(true); // 假名字之外唯一的线索
  });
});

describe("render：schema 经济化档位（裁定 12②③ + 2026-09-24 补判③）", () => {
  it("满配成本贵过正文 → 降 compact 档；该档收掉的就是那句正文首行", () => {
    const thin = renderOutline(rootsOf(THIN), GOOD, Buffer.byteLength(THIN, "utf8"), ON);
    expect(thin.presentation.form).toBe("compact");
    expect(thin.entries.every((e) => e.summary_preview === "")).toBe(true);
    expect(cost(thin.entries)).toBeGreaterThan(Buffer.byteLength(THIN, "utf8") * CONFIG.outlineCompactOverheadRatio);
    const thick = renderDeep(GOOD, ON);
    expect(thick.presentation.form).toBe("tree");
    expect(cost(thick.entries)).toBeLessThanOrEqual(
      Buffer.byteLength(DEEP, "utf8") * CONFIG.outlineCompactOverheadRatio,
    );
    expect(thick.entries.filter((e) => e.children_count === 0).every((e) => e.summary_preview.length > 0)).toBe(true);
  });

  it("开关关时 compact 永不出现——瘦的东西都不出网，报它就是报假话", () => {
    const thin = renderOutline(rootsOf(THIN), GOOD, Buffer.byteLength(THIN, "utf8"), OFF);
    expect(thin.presentation.form).not.toBe("compact");
    expect(thin.presentation.form).toBe("tree");
  });

  it("大纲载体恒为 markdown（裁定 20）——条目多少不再换载体", () => {
    const ROWS = 25; // 旧行式阈值 20 之上：条目多寡不再影响载体（rowTable 已随 2026-10-09 裁定删除）
    const many = ["# 根\n"];
    for (let i = 0; i < ROWS; i++) many.push(`## 节${i}\n\n正文${i}。\n`);
    const src = many.join("\n");
    const big = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    expect(big.totalEntries).toBeGreaterThanOrEqual(ROWS);
    // 原口径是"整表达阈值切 CSV、不足给 JSON"；裁定 20 之后大纲只有一种载体
    expect(big.presentation.encoding).toBe("markdown");
    const small = renderOutline(rootsOf("# 甲\n\n内容。\n\n## 乙\n\n内容。\n"), GOOD, 100, OFF);
    expect(small.presentation.encoding).toBe("markdown");
  });

  it("目录行形态：井号来自原文、尾注三项齐（{起-止 子节数 规模}）", () => {
    const src = "# 根\n\n正文。\n\n## 甲 服务划分\n\n内容若干。\n\n## 乙\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    const lines = renderOutlineLines(rendered.entries, FLC).split("\n");
    expect(lines).toHaveLength(rendered.entries.length);
    expect(lines[0]).toMatch(/^# 根 \{\d+-\d+ \d+ [\d.]+k?\}$/);
    // 层级不合成：井号数就是原文的井号数，多印一遍会让"这一行逐字等于源文件那一行"破功
    expect(lines[1].startsWith("## 甲 服务划分 {")).toBe(true);
    expect(renderOutlineLines([], FLC)).toBe("");
  });

  it("尾注后跟高频词 tags（批 B 裁定 4）；无 tags 时不印方括号", () => {
    const src = "# 根\n\n正文。\n\n## 甲\n\n内容。\n";
    const roots = rootsOf(src);
    const tags = new Map([[roots[0].children[0].id, ["npm", "install", "配置"]]]);
    const withTags = renderOutline(roots, GOOD, Buffer.byteLength(src, "utf8"), OFF, tags);
    const lines = renderOutlineLines(withTags.entries, FLC).split("\n");
    expect(lines[1]).toMatch(/^## 甲 \{\d+-\d+ \d+ [\d.]+k?\} \[npm, install, 配置\]$/);
    expect(lines[0]).toMatch(/\}$/); // 根节没给 tags → 行尾就是尾注，没有空括号
    // 还原回路：tags 也经得起"从行尾往前剥"（词表词不含 `]`，解析收紧见 csv helper 说明）
    const back = outlineEntries({ presentation: withTags.presentation, outline: lines.join("\n") });
    expect(back[1].tags).toEqual(["npm", "install", "配置"]);
    expect(back[0].tags).toEqual([]);
  });

  it("setext 标题在目录里没有井号——按裁定照原文印、不补", () => {
    const src = "概述\n=====\n\n正文。\n\n# 另一节\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    expect(renderOutlineLines(rendered.entries, FLC).split("\n")[0]).toMatch(/^概述 \{/);
  });

  it("单行限长（裁定 22⑥）：2000 字符以内的标题逐字，超出的部分砍掉并明说，尾注始终完整", () => {
    const base = {
      section_id: "s-x",
      level: 2,
      line_range: [7, 9] as [number, number],
      size_bytes: 12,
      summary_preview: "",
      preview_line: 8,
      children_count: 0,
      title_ordinal: 1,
      tags: [] as string[],
    };
    const at = Array.from({ length: CONFIG.outlineLineMaxChars }, () => "字").join("");
    const over = `${at}再多一些就不该出现在网上`;
    const keep = (title: string): string => outlineLine({ ...base, title });

    expect(keep(at)).toBe(`${at} {7-9 0 12}`); // 逐字，且不带截断标记
    const line = keep(over);
    expect(line).toContain(`...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`);
    expect(Array.from(line.slice(0, line.indexOf("...(over"))).join("")).toBe(at);
    expect(line.endsWith("{7-9 0 12}")).toBe(true); // 入口没被砍掉
  });

  it("尾注形状回归（DESIGN §11 待办 9 欠的那条）：标题里连两段都像尾注，还原仍逐字正确", () => {
    // 防的是将来有人把"从行尾往前剥最后一段"改成"从左往右找第一个花括号"——那会悄悄吃掉标题
    const src =
      "# 正常节\n\n正文。\n\n## 配置 {5-24 4 2629}\n\n内容。\n\n## 更狠 {1-1 0 1000} {2-2 0 2000}\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    const wire = renderOutlineLines(rendered.entries, FLC);
    const parsed = outlineEntries({ presentation: rendered.presentation, outline: wire });
    expect(parsed.map((e) => e.title)).toEqual([
      "# 正常节",
      "## 配置 {5-24 4 2629}",
      "## 更狠 {1-1 0 1000} {2-2 0 2000}",
    ]);
  });
});

describe("同名节显示序号（2026-11-22 DESIGN 高重复标题文档适配 §三）", () => {
  /** 30 个同名节的日志形态：目录行是 Agent 唯一的定位凭据，第 2 个起必须能区分 */
  const LOG = ["# 日志", ...Array.from({ length: 30 }, (_, i) => `## Tool: read\n\n第 ${i + 1} 轮。\n`)].join("\n");

  it("第 1 个不加后缀，第 2 个起印 ` (n)`——只动显示，不动 title", () => {
    const rendered = renderOutline(rootsOf(LOG), GOOD, Buffer.byteLength(LOG, "utf8"), OFF);
    const lines = renderOutlineLines(rendered.entries, FLC).split("\n");
    expect(lines[1].startsWith("## Tool: read {")).toBe(true); // 第 1 个：原样
    expect(lines[2].startsWith("## Tool: read (2) {")).toBe(true);
    expect(lines[3].startsWith("## Tool: read (3) {")).toBe(true);
    expect(lines[30].startsWith("## Tool: read (30) {")).toBe(true);
    // 元数据不变：title 逐字、section_id 走既有同名去重
    expect(rendered.entries.filter((e) => e.level === 2).every((e) => e.title === "## Tool: read")).toBe(true);
    expect(rendered.entries[1].section_id).toBe("s-日志--tool-read");
    expect(rendered.entries[2].section_id).toBe("s-日志--tool-read-dup2");
    expect(rendered.entries.map((e) => e.title_ordinal)).toEqual([1, ...Array.from({ length: 30 }, (_, i) => i + 1)]);
  });

  it("无重名的普通文档：目录逐字节不变（回归钉死）", () => {
    const src = "# 甲\n\n正文。\n\n## 乙\n\n内容。\n\n## 丙\n\n内容。\n";
    const rendered = renderOutline(rootsOf(src), GOOD, Buffer.byteLength(src, "utf8"), OFF);
    const lines = renderOutlineLines(rendered.entries, FLC).split("\n");
    // 逐行逐字等于"标题 + 尾注"，一个多余字符都不许有
    for (const line of lines) expect(line).not.toMatch(/\(\d+\) \{/);
    expect(lines[0]).toMatch(/^# 甲 \{\d+-\d+ \d+ \d+\}$/);
    expect(rendered.entries.every((e) => e.title_ordinal === 1)).toBe(true);
  });

  it("序号在截断之后追加：超长标题仍是「前缀 + 截断标记 + 序号 + 尾注」", () => {
    const at = Array.from({ length: CONFIG.outlineLineMaxChars }, () => "字").join("");
    const entry: Entries[number] = {
      section_id: "s-x",
      title: `## ${at}再多一些`,
      level: 2,
      line_range: [7, 9],
      size_bytes: 12,
      summary_preview: "",
      preview_line: 8,
      children_count: 0,
      title_ordinal: 2,
      tags: [],
    };
    const line = outlineLine(entry);
    expect(line).toContain(`...(over ${CONFIG.outlineLineMaxChars} code points; truncated)`);
    expect(line).toMatch(/\(over \d+ code points; truncated\) \(2\) \{7-9 0 12\}$/);
  });

  it("还原器把序号从 title 里摘出来单列，title 仍与原文标题同形", () => {
    const rendered = renderOutline(rootsOf(LOG), GOOD, Buffer.byteLength(LOG, "utf8"), OFF);
    const wire = renderOutlineLines(rendered.entries, FLC);
    const back = outlineEntries({ presentation: rendered.presentation, outline: wire });
    expect(back[1].title).toBe("## Tool: read");
    expect(back[1].title_ordinal).toBe(1);
    expect(back[2].title).toBe("## Tool: read");
    expect(back[2].title_ordinal).toBe(2);
    // 还原出的坐标仍能一一对应
    expect(back.map((e) => e.line_range[0])).toEqual(rendered.entries.map((e) => e.line_range[0]));
  });
});

describe("stripPrintedOrdinal：只剥我们自己印的序号（与 stripTruncMark 同族）", () => {
  it("剥 ≥2 的纯数字序号并回带那个数", () => {
    expect(stripPrintedOrdinal("## Tool: read (2)")).toEqual({ text: "## Tool: read", ordinal: 2 });
    expect(stripPrintedOrdinal("Thinking (30)")).toEqual({ text: "Thinking", ordinal: 30 });
  });

  it("`(1)` 不是我们的产品（第 1 个从不印后缀）：一个字符都不动", () => {
    expect(stripPrintedOrdinal("## Tool: read (1)")).toEqual({ text: "## Tool: read (1)", ordinal: null });
  });

  it("真标题恰好以括号数字结尾：剥出来只当出现次序，匹配层先原样对", () => {
    // `结论 (2026)` 与自印序号同形。剥出来只会拿去按"第 2026 次出现"筛——文档里没有这一节，
    // 于是落到 miss 而不是误读（原样优先那一级在匹配层先跑，见 router 的 resolveByHeading）
    expect(stripPrintedOrdinal("结论 (2026)")).toEqual({ text: "结论", ordinal: 2026 });
    expect(stripPrintedOrdinal("(2)")).toEqual({ text: "(2)", ordinal: null });
  });

  it("非数字/无空格/不在末尾一律不剥", () => {
    expect(stripPrintedOrdinal("结论 (二)")).toEqual({ text: "结论 (二)", ordinal: null });
    expect(stripPrintedOrdinal("结论(2)")).toEqual({ text: "结论(2)", ordinal: null });
    expect(stripPrintedOrdinal("结论 (2) 后缀")).toEqual({ text: "结论 (2) 后缀", ordinal: null });
    expect(stripPrintedOrdinal("结论")).toEqual({ text: "结论", ordinal: null });
  });
});

describe("section children 共享双闸纯函数", () => {
  const child = (title: string, line = 1) => ({
    section_id: `s-${line}`,
    line,
    title,
    size_bytes: 1,
    omitted: false,
  });

  it("字节闸先撞：多字节（emoji）标题按 UTF-8 字节截短，码元仍在上限内", () => {
    const emptyBytes = Buffer.byteLength(JSON.stringify([child("")]), "utf8");
    // emoji 每码点 4 字节；求最大可交付 emoji 数 m（UTF-8 字节恰好 ≤ 闸）
    const m = Math.floor((CONFIG.sectionChildrenMaxBytes - emptyBytes) / 4);
    const ok = child("🚀".repeat(m));
    expect(Buffer.byteLength(JSON.stringify([ok]), "utf8")).toBeLessThanOrEqual(CONFIG.sectionChildrenMaxBytes);
    expect(Array.from(JSON.stringify([ok])).length).toBeLessThanOrEqual(CONFIG.sectionChildrenMaxCodepoints);
    expect(capSectionChildren([ok])).toMatchObject({
      children: [ok],
      total: 1,
      truncated: false,
      limitedBy: null,
    });

    const over = child("🚀".repeat(m + 1));
    expect(Buffer.byteLength(JSON.stringify([over]), "utf8")).toBeGreaterThan(CONFIG.sectionChildrenMaxBytes);
    expect(Array.from(JSON.stringify([over])).length).toBeLessThanOrEqual(CONFIG.sectionChildrenMaxCodepoints);
    expect(capSectionChildren([over])).toMatchObject({ children: [], total: 1, truncated: true, limitedBy: "bytes" });
  });

  it("码元闸先撞：纯 ASCII 标题按 Unicode 码点截短，字节仍在上限内", () => {
    const emptyCps = Array.from(JSON.stringify([child("")])).length;
    const m = CONFIG.sectionChildrenMaxCodepoints - emptyCps; // 追加 m 个 ASCII 码点，使总数恰为码元闸
    const ok = child("x".repeat(m));
    expect(Array.from(JSON.stringify([ok])).length).toBe(CONFIG.sectionChildrenMaxCodepoints);
    expect(Buffer.byteLength(JSON.stringify([ok]), "utf8")).toBeLessThanOrEqual(CONFIG.sectionChildrenMaxBytes);
    expect(capSectionChildren([ok])).toMatchObject({
      children: [ok],
      total: 1,
      truncated: false,
      limitedBy: null,
    });

    const over = child("x".repeat(m + 1));
    expect(Array.from(JSON.stringify([over])).length).toBe(CONFIG.sectionChildrenMaxCodepoints + 1);
    expect(capSectionChildren([over])).toMatchObject({
      children: [],
      total: 1,
      truncated: true,
      limitedBy: "codepoints",
    });
  });

  it("两闸同时撞：同一 child 让字节与码元都越线时标 both，不硬报 bytes（P2-2）", () => {
    // 单个 emoji 标题：码点 ≈ m、字节 ≈ 4m。取 m = 码元闸，则码点略超 12000、字节 ≈48000 超 36000，两闸同时越线
    const both = child("🚀".repeat(CONFIG.sectionChildrenMaxCodepoints));
    expect(Buffer.byteLength(JSON.stringify([both]), "utf8")).toBeGreaterThan(CONFIG.sectionChildrenMaxBytes);
    expect(Array.from(JSON.stringify([both])).length).toBeGreaterThan(CONFIG.sectionChildrenMaxCodepoints);
    expect(capSectionChildren([both])).toMatchObject({
      children: [],
      total: 1,
      truncated: true,
      limitedBy: "both",
    });
  });

  it("试算统一 omitted=false，实际响应保留 true，且真实数组不越试算闸", () => {
    const source = Array.from({ length: 51 }, (_, i) => ({ ...child(`c${i}`, i + 1), omitted: i % 2 === 0 }));
    const window = capSectionChildren(source);
    expect(window.children).toHaveLength(50);
    expect(window.total).toBe(51);
    expect(window.truncated).toBe(true);
    expect(window.limitedBy).toBe("count");
    expect(window.children[0].omitted).toBe(true);
    const trial = window.children.map((entry) => ({ ...entry, omitted: false }));
    expect(Buffer.byteLength(JSON.stringify(window.children), "utf8")).toBeLessThanOrEqual(
      Buffer.byteLength(JSON.stringify(trial), "utf8"),
    );
  });

  it("已接收前缀也按 omitted=false 试算：1 码点差不得让 section/outline 判定分叉", () => {
    const next = child("next", 2);
    const emptyFirst = { ...child("", 1), omitted: true };
    const conservativeCps = Array.from(JSON.stringify([{ ...emptyFirst, omitted: false }, next])).length;
    const first = { ...emptyFirst, title: "x".repeat(CONFIG.sectionChildrenMaxCodepoints + 1 - conservativeCps) };
    expect(Array.from(JSON.stringify([{ ...first, omitted: false }, next])).length).toBe(
      CONFIG.sectionChildrenMaxCodepoints + 1,
    );
    expect(Array.from(JSON.stringify([first, next])).length).toBe(CONFIG.sectionChildrenMaxCodepoints);
    expect(capSectionChildren([first, next])).toMatchObject({
      children: [first],
      total: 2,
      truncated: true,
      limitedBy: "codepoints",
    });
  });
});

describe("paginate：双闸 + 行号游标（裁定 22）", () => {
  const all = renderOutline(rootsOf(DEEP), GOOD, Buffer.byteLength(DEEP, "utf8"), OFF).entries;

  it("两闸都不咬时一窗给完：truncated=false、无续读游标、还差 0 条", () => {
    const w = paginateOutline(all, undefined, UNLIMITED, FLC);
    expect(w.entries).toEqual(all);
    expect(w).toMatchObject({ truncated: false, next_outline_from_line: null, remaining_entries: 0 });
  });

  it("撞字节闸：本窗真实字节不越线，且再加一条就越线（maximal，不重不漏）", () => {
    const limits = { maxBytes: wireBytes(all.slice(0, 2)) + 1, maxLines: Number.MAX_SAFE_INTEGER };
    const w = paginateOutline(all, undefined, limits, FLC);
    expect(wireBytes(w.entries)).toBeLessThanOrEqual(limits.maxBytes);
    expect(w.entries.length).toBe(2);
    const wouldBe = wireBytes(all.slice(0, 3));
    expect(wouldBe).toBeGreaterThan(limits.maxBytes);
  });

  it("撞行数闸：开关开态下一节占两行就算两行的额度（无特例，2026-09-24 补判⑤）", () => {
    const limits = { maxBytes: Number.MAX_SAFE_INTEGER, maxLines: 5 };
    const off = paginateOutline(all, undefined, limits, FLC);
    const on = paginateOutline(
      renderOutline(rootsOf(DEEP), GOOD, Buffer.byteLength(DEEP, "utf8"), ON).entries,
      undefined,
      limits,
      FLC,
    );
    expect(off.entries.length).toBe(5); // 关态一条一行，五行装五条
    expect(on.entries.length).toBe(4); // 第 4 条是叶子要占两行 ⇒ 第 5 条挤不进
    expect(wireLines(on.entries)).toBe(5); // 闸数的是物理行，不是条目数
    expect(on.truncated).toBe(true);
  });

  it("首条独占：两闸都小于首条成本时仍交付一条，游标照样前进（续读不死锁）", () => {
    const w = paginateOutline(all, undefined, { maxBytes: 1, maxLines: 1 }, FLC);
    expect(w.entries).toHaveLength(1);
    expect(w.entries[0]).toBe(all[0]);
    expect(w.truncated).toBe(true);
    expect(w.next_outline_from_line).toBe(all[1].line_range[0]);
  });

  it("游标就是源文件行号：各窗拼接 = 完整呈现序列，且每窗游标 = 下窗首条的起始行", () => {
    const limits = { maxBytes: wireBytes(all.slice(0, 2)) + 1, maxLines: 2 };
    const collected: typeof all = [];
    let fromLine: number | undefined = undefined;
    let windows = 0;
    for (;;) {
      const w = paginateOutline(all, fromLine, limits, FLC);
      expect(w.entries.length).toBeGreaterThan(0); // 必有前进量
      collected.push(...w.entries);
      windows++;
      if (!w.truncated) break;
      fromLine = w.next_outline_from_line!;
      expect(fromLine).toBe(all[collected.length].line_range[0]); // 同一坐标系，不是序位
      expect(w.remaining_entries).toBe(all.length - collected.length); // 还差 N 条如实报
      if (++windows > 50) throw new Error("翻页未收敛");
    }
    expect(collected.map((e) => e.section_id)).toEqual(all.map((e) => e.section_id));
    expect(windows).toBeGreaterThan(1);
  });

  it("游标落在某节中间 → 从起始行 ≥ 它的第一条接着给，不回退重复交付", () => {
    const mid = all[1].line_range[0] + 1; // 第二条内部的行：它的目录行印在更早那一行上
    const w = paginateOutline(all, mid, UNLIMITED, FLC);
    expect(w.entries[0]).toBe(all[2]);
  });

  it("游标越过最后一条 → 空窗 + truncated=false，续读闭环自然收尾", () => {
    const beyond = all[all.length - 1].line_range[0] + 1000;
    const w = paginateOutline(all, beyond, UNLIMITED, FLC);
    expect(w.entries).toHaveLength(0);
    expect(w.truncated).toBe(false);
    expect(w.next_outline_from_line).toBeNull();
  });

  it("窗口边界不因折叠而错位（裁定 11 守卫）：折叠后的序列一窗装得下", () => {
    const folded = renderOutline(rootsOf(DEEP), POOR, Buffer.byteLength(DEEP, "utf8"), OFF).entries;
    const w = paginateOutline(
      folded,
      folded[1].line_range[0],
      {
        maxBytes: CONFIG.outlineWindowMaxBytes,
        maxLines: CONFIG.outlineWindowMaxLines,
      },
      FLC,
    );
    expect(w.entries[0].section_id).toBe(folded[1].section_id);
    expect(w.next_outline_from_line).toBeNull();
  });
});

describe("截断标记同族化（2026-10-09 台账 P1-11：闸值参数化 + 任意闸值剥尾）", () => {
  it("truncateHeading 默认走大纲行闸（2000），显式闸值走自己的标记", () => {
    const long = "题".repeat(3000);
    expect(truncateHeading(long)).toBe(`${"题".repeat(CONFIG.outlineLineMaxChars)}${LINE_TRUNC_MARK}`);
    expect(truncateHeading(long, 200)).toBe(`${"题".repeat(200)}...(over 200 code points; truncated)`);
    expect(truncateHeading("短标题", 200)).toBe("短标题"); // 闸内原样
  });

  it("stripTruncMark 剥任意闸值的同族标记，数字不对/无标记一律不动", () => {
    expect(stripTruncMark("## 甲...(over 2000 code points; truncated)")).toBe("## 甲");
    expect(stripTruncMark("乙...(over 200 code points; truncated)")).toBe("乙");
    expect(stripTruncMark("无标记标题")).toBe("无标记标题");
    expect(stripTruncMark("标题...(over abc code points; truncated)")).toBe("标题...(over abc code points; truncated)"); // 非数字拒剥
    expect(stripTruncMark("标题...(over  code points; truncated)")).toBe("标题...(over  code points; truncated)"); // 空数字拒剥
    expect(stripTruncMark("前缀...(over 9 code points; truncated) 后缀")).toBe(
      "前缀...(over 9 code points; truncated) 后缀",
    ); // 不在末尾拒剥
  });
});
