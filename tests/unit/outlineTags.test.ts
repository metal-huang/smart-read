/**
 * 大纲 tags 单测（DESIGN 20261009 tags切词策略可插拔：top 5、每个 ≤20 码位、按词频降序）。
 * 覆盖：频率排序与同频决胜、候选过滤（标题扣除 / 英文停用词 / df 比率 / 单字 / 纯数字 /
 * CJK 整词虚词黑名单）、20 码位截断、数量上限、空节、词级数据源无碎片假词、buildAllTags 端到端。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, type SearchSectionDoc } from "../../src/search/searchIndex.js";
import { buildAllTags, sectionTags } from "../../src/search/outlineTags.js";
import { createIcuTokenizer } from "../../src/search/wordTokenizer.js";

const OPTS = { maxTags: 5, maxChars: 20 };
const doc = (wordTf: Record<string, number>): SearchSectionDoc => ({
  id: "s-x",
  lines: [1],
  tf: new Map(),
  wordTf: new Map(Object.entries(wordTf)),
});

describe("排序与上限", () => {
  it("按词频降序取 top N；同频按码元字典序（跨环境确定）", () => {
    const tags = sectionTags(doc({ install: 5, npm: 3, beta: 2, alpha: 2, config: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install", "npm", "alpha", "beta", "config"]);
  });

  it("候选超过 maxTags 时截断到 5 个", () => {
    const wordTf = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`term${i}`, 8 - i]));
    expect(sectionTags(doc(wordTf), new Map(), 3, OPTS)).toHaveLength(5);
  });

  it("单 tag 超 maxChars 码位直接截断", () => {
    const tags = sectionTags(doc({ abcdefghijklmnopqrstuvwxyz: 2, npm: 1 }), new Map(), 3, OPTS);
    expect(tags[0]).toBe("abcdefghijklmnopqrst");
    expect(Array.from(tags[0] ?? "")).toHaveLength(20);
  });

  it("空节 → 空 tags", () => {
    expect(sectionTags(doc({}), new Map(), 3, OPTS)).toEqual([]);
  });
});

describe("标题回声扣除（裁定 T6：先扣后滤）", () => {
  it("标题词全额扣除，正文独有词登顶", () => {
    const tags = sectionTags(doc({ 配置: 3, install: 5, npm: 2 }), new Map([["配置", 3]]), 3, OPTS, new Set(["配置"]));
    expect(tags).toEqual(["install", "npm"]);
  });

  it("扣完候选为空 → 空 tags（不用标题词凑数）", () => {
    const tags = sectionTags(doc({ 配置: 9 }), new Map([["配置", 1]]), 3, OPTS, new Set(["配置"]));
    expect(tags).toEqual([]);
  });

  it("不传 exclude（PREAMBLE/chunk 桶）＝不扣除", () => {
    expect(sectionTags(doc({ 配置: 9 }), new Map(), 3, OPTS)).toEqual(["配置"]);
  });
});

describe("候选过滤（取值依据见 IMPL）", () => {
  it("英文停用词不过滤则 tags 恒为 the/and/of：必须剔除", () => {
    const tags = sectionTags(doc({ the: 100, and: 80, install: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install"]);
  });

  it("纯数字串剔除（「10」「11」这类编号对小节没有表意能力）", () => {
    const tags = sectionTags(doc({ "2026": 99, install: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install"]);
  });

  it("CJK 整词虚词黑名单剔除（裁定 T5：只拦整词，不按字过滤）", () => {
    const tags = sectionTags(doc({ 为什么: 50, 这些: 40, 如果: 30, 安装: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["安装"]);
  });

  it("含功能字的词典整词保留（「会议」「可见」是正当标签——与旧按字过滤的分界）", () => {
    const tags = sectionTags(doc({ 会议: 50, 可见: 40 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["会议", "可见"]);
  });

  it("df 比率 > 0.5 的词剔除（遍布各节无区分度）；恰好 0.5 保留", () => {
    const df = new Map([
      ["readme", 3], // 3/4 > 0.5 → 剔除
      ["setup", 2], // 2/4 = 0.5 → 保留
    ]);
    const tags = sectionTags(doc({ readme: 99, setup: 1 }), df, 4, OPTS);
    expect(tags).toEqual(["setup"]);
  });

  it("桶太少（<4）时 df 比率失真，该道过滤停用", () => {
    const df = new Map([["readme", 3]]); // 3/3 = 1.0，但 docCount < 4 → 保留
    const tags = sectionTags(doc({ readme: 99, setup: 1 }), df, 3, OPTS);
    expect(tags[0]).toBe("readme");
  });

  it("单字候选剔除（ICU 对未收录词拆出的单字信息量不足，裁定 T2/T5③）", () => {
    const tags = sectionTags(doc({ 安: 99, 安装: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["安装"]);
  });

  it("同频决胜先按 df 降序（更有全文档代表性的靠前），再按码元字典序", () => {
    const df = new Map([
      ["beta", 2], // 2/4 = 0.5，比率闸恰好放行
      ["alpha", 1],
    ]);
    const tags = sectionTags(doc({ beta: 2, alpha: 2 }), df, 4, OPTS);
    expect(tags).toEqual(["beta", "alpha"]); // df 降序压过字典序
  });
});

describe("buildAllTags 端到端（数据源 = wordTf，裁定 T1）", () => {
  it("每个建档桶都有条目；tags 内容与逐节调用一致", () => {
    const text = ["# Alpha", "install install install npm", "## Beta", "config config install"].join("\n");
    const p = indexSections(parseStructure(text));
    const ls = buildLineStarts(text);
    const idx = buildSearchIndex(p.roots, text, ls);
    const all = buildAllTags(idx, OPTS);
    expect(all.size).toBe(idx.docs.length);
    const tk = createIcuTokenizer();
    for (const d of idx.docs) {
      // 与 buildAllTags 同款标题扣除，两边才能对齐
      const node = idx.anchorable.get(d.id);
      const exclude = node ? new Set(tk.words(node.title)) : undefined;
      expect(all.get(d.id)).toEqual(sectionTags(d, idx.wordDocFreq, idx.docs.length, OPTS, exclude));
    }
    // 标题词 alpha/beta 被扣除（裁定 T6）——旧口径（标题词进 tags）在这里断言死
    expect(all.get("s-alpha")).toEqual(["install", "npm"]);
    expect(all.get("s-alpha--beta")).toEqual(["config", "install"]);
  });

  it("词级数据源：跨词碎片与滑窗假词不再出现（盲测病例钉死）", () => {
    const text = ["# 迷走神经", "熬夜会激活迷走神经，这是双层解释", "## 睡眠", "睡眠不足让人困倦"].join("\n");
    const p = indexSections(parseStructure(text));
    const idx = buildSearchIndex(p.roots, text, buildLineStarts(text));
    const all = buildAllTags(idx, OPTS);
    const tags = all.get("s-迷走神经") ?? [];
    for (const t of tags) {
      expect(t).not.toBe("走神"); // bigram 滑窗假词
      expect(t).not.toBe("层解"); // 跨词碎片
      expect(t).not.toBe("么睡");
    }
    // 标题词被扣除，正文独有词登顶（验收例：正文独有词登顶）
    expect(tags).toContain("熬夜");
    expect(tags).toContain("双层");
  });

  it("扣完为空的节 tags 为空数组（内容被标题覆盖）", () => {
    const text = ["# 安装", "安装 安装 安装"].join("\n");
    const p = indexSections(parseStructure(text));
    const idx = buildSearchIndex(p.roots, text, buildLineStarts(text));
    expect(buildAllTags(idx, OPTS).get("s-安装")).toEqual([]);
  });
});
