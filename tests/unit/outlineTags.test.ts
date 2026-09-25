/**
 * 大纲 tags 单测（DESIGN M4 search §6，裁定 4：top 5、每个 ≤20 码位、按词频降序）。
 * 覆盖：频率排序与同频字典序、三道候选过滤（英文功能词 / df 比率 / 单字）、
 * 20 码位截断、数量上限、空节、buildAllTags 端到端。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, type SearchSectionDoc } from "../../src/search/searchIndex.js";
import { buildAllTags, sectionTags } from "../../src/search/outlineTags.js";

const OPTS = { maxTags: 5, maxChars: 20 };
const doc = (tf: Record<string, number>): SearchSectionDoc => ({
  id: "s-x",
  lines: [1],
  tf: new Map(Object.entries(tf)),
});

describe("排序与上限", () => {
  it("按词频降序取 top N；同频按码元字典序（跨环境确定）", () => {
    const tags = sectionTags(doc({ install: 5, npm: 3, beta: 2, alpha: 2, config: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install", "npm", "alpha", "beta", "config"]);
  });

  it("候选超过 maxTags 时截断到 5 个", () => {
    const tf = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`term${i}`, 8 - i]));
    expect(sectionTags(doc(tf), new Map(), 3, OPTS)).toHaveLength(5);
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

describe("候选过滤（取值依据见 IMPL）", () => {
  it("英文功能词不过滤则 tags 恒为 the/and/of：必须剔除", () => {
    const tags = sectionTags(doc({ the: 100, and: 80, install: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install"]);
  });

  it("纯数字串剔除（「10」「11」这类编号对小节没有表意能力）", () => {
    const tags = sectionTags(doc({ "2026": 99, install: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["install"]);
  });

  it("含 CJK 功能字的 bigram 剔除（滑窗不辨词边界，功能字参与的多半不是词）", () => {
    const tags = sectionTags(doc({ 与整: 50, 为镜: 40, 一个: 30, 安装: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["安装"]);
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

  it("单字候选剔除（索引 unigram 是为单字查询打分准备的，当标签信息量不足）", () => {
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

describe("buildAllTags 端到端", () => {
  it("每个建档桶都有条目；tags 内容与逐节调用一致", () => {
    const text = ["# Alpha", "install install install npm", "## Beta", "config config install"].join("\n");
    const p = indexSections(parseStructure(text));
    const ls = buildLineStarts(text);
    const idx = buildSearchIndex(p.roots, text, ls);
    const all = buildAllTags(idx, OPTS);
    expect(all.size).toBe(idx.docs.length);
    for (const d of idx.docs) {
      expect(all.get(d.id)).toEqual(sectionTags(d, idx.docFreq, idx.docs.length, OPTS));
    }
    // docCount=2 < 4 时 df 过滤停用，纯按词频；标题文本进本节词频（alpha/beta 各计 1 次）
    expect(all.get("s-alpha")).toEqual(["install", "alpha", "npm"]);
    // install 横跨两桶（df=2），同频决胜压过 beta（df=1）
    expect(all.get("s-alpha--beta")).toEqual(["config", "install", "beta"]);
  });
});
