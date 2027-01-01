/**
 * 搜索索引与查询管线单测（DESIGN M4 search §5）。
 * 覆盖：行归属（最深节属主 / 父节 trailing 行 / PREAMBLE 桶）、CJK 单字与 bigram 命中、
 * BM25 排序、fuzzy 兜底（零命中才触发 + method 标注）、空命中、降级文档、确定性。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { PREAMBLE_DOC_ID, buildSearchIndex, runSearch } from "../../src/search/searchIndex.js";

const DOC = [
  "前言 lead paragraph", // 1
  "", // 2
  "# Alpha", // 3
  "alpha body install", // 4
  "## Beta", // 5
  "beta install install", // 6
  "tail of alpha", // 7
  "# Gamma", // 8
  "gamma body", // 9
].join("\n");

const buildIndex = (text: string) => {
  const indexed = indexSections(parseStructure(text));
  return buildSearchIndex(indexed.roots, text, buildLineStarts(text));
};

const idx = buildIndex(DOC);
const owner = (n: number) => idx.lineOwner.get(n)!;
const search = (query: string, text = DOC) => runSearch(buildIndex(text), query).hits;

describe("行归属（一行的属主是包含它的最深的节）", () => {
  it("子节行归子节——尾部内容到下个标题前都归该子节（Markdown 无显式闭合）", () => {
    expect(owner(6)).toBe(owner(5)); // Beta 正文与 Beta 标题同桶
    expect(owner(7)).toBe(owner(5)); // "tail of alpha" 结构上仍是 Beta 的内容
    expect(owner(4)).toBe(owner(3)); // Alpha 直接内容
    expect(owner(7)).not.toBe(owner(3)); // 绝不回挂父节
  });

  it("首标题前的散行归 PREAMBLE 桶：可搜索，无锚点", () => {
    expect(owner(1)).toBe(PREAMBLE_DOC_ID);
    expect(owner(2)).toBe(PREAMBLE_DOC_ID);
    expect(idx.anchorable.has(PREAMBLE_DOC_ID)).toBe(false);
    expect(idx.anchorable.has(owner(3))).toBe(true);
  });

  it("df 按桶计：install 出现在 Alpha 与 Beta 两个桶", () => {
    expect(idx.docFreq.get("install")).toBe(2);
    expect(idx.docFreq.get("gamma")).toBe(1);
  });
});

describe("BM25 命中与排序", () => {
  it("命中按节 BM25 分降序：tf 更高的 Beta 排在 Alpha 前", () => {
    const hits = search("install");
    expect(hits.map((h) => h.line)).toEqual([6, 4]);
    expect(hits.every((h) => h.method === "exact")).toBe(true);
  });

  it("PREAMBLE 桶同样参与命中", () => {
    const hits = search("lead");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ line: 1, docId: PREAMBLE_DOC_ID });
  });

  it("标题行本身就是命中行（标题文本进入本节词频）", () => {
    const hits = search("gamma");
    expect(hits.map((h) => h.line)).toEqual([8, 9]);
  });

  it("确定性：同输入两次搜索结果全等", () => {
    expect(search("install")).toEqual(search("install"));
  });
});

describe("CJK：bigram 与单字 unigram", () => {
  const CJK_DOC = ["# 安装指南", "运行命令安装依赖。", "# 使用", "调用它即可。"].join("\n");

  it("双字查询按 bigram 命中", () => {
    const hits = search("安装", CJK_DOC);
    expect(hits.map((h) => h.line).sort()).toEqual([1, 2]);
  });

  it("单字查询靠 unigram 命中（tokenizer 只出 bigram，不补 unigram 则单字永远查无）", () => {
    const hits = search("装", CJK_DOC);
    expect(hits.map((h) => h.line).sort()).toEqual([1, 2]);
    expect(hits.every((h) => h.method === "exact")).toBe(true);
  });
});

describe("命中标注分层（DESIGN search命中标注分层，裁定 S1/S2）", () => {
  it("多词查询：含全部查询词的行标 exact", () => {
    const hits = search("alpha install");
    expect(hits.find((h) => h.line === 4)!.method).toBe("exact");
  });

  it("多词查询：只含部分查询词的行标 partial（旧行为在此丢弃命中词信息）", () => {
    // 行 6 只含 install、行 7 只含 alpha——任一命中词即命中，但都不齐
    const hits = search("alpha install");
    expect(hits.find((h) => h.line === 6)!.method).toBe("partial");
    expect(hits.find((h) => h.line === 7)!.method).toBe("partial");
  });

  it("查询词去重：重复词不抬高全中门槛", () => {
    const hits = search("install install install");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.method === "exact")).toBe(true);
  });

  it("子串语义钉死：双字查询命中包含它的长词所在行，落 exact（对标 Grep）", () => {
    const hits = search("走神", "# 甲\n迷走神经张力。");
    expect(hits.map((h) => h.line)).toEqual([2]);
    expect(hits[0].method).toBe("exact");
  });
});

describe("fuzzy 兜底（裁定 3：BM25 零命中才触发，两层不混合）", () => {
  it("拼写变体经 fuzzy 命中，method 标 fuzzy", () => {
    const hits = search("instal");
    expect(hits.map((h) => h.line)).toEqual([6, 4]);
    expect(hits.every((h) => h.method === "fuzzy")).toBe(true);
  });

  it("BM25 有命中时绝不走 fuzzy", () => {
    const hits = search("install");
    expect(hits.some((h) => h.method === "fuzzy")).toBe(false);
  });

  it("terms 回带本层实际词集（命中行聚焦的定位词源）：主层=切词去重，兜底层=扩展词", () => {
    // 兜底层命中的行含的是扩展词而非原始查询词——聚焦必须拿扩展词去行内定位才找得到命中点
    const main = runSearch(buildIndex(DOC), "install install");
    expect(main.terms).toEqual(["install"]);
    const fuzzy = runSearch(buildIndex(DOC), "instal");
    expect(fuzzy.terms).toEqual(["install"]); // 编辑距离 1 扩展出正文真词
  });

  it("fuzzy 也扩展不出词时返回空（由调用方走空命中建议路径）", () => {
    expect(search("zzzzzz")).toEqual([]);
  });

  it("CJK 词零命中即空，不走 fuzzy（2026-09-27 裁定②）", () => {
    // CJK_DOC 里有"安装"；"安袉"与"安装"编辑距离 1，裁定②前会被扩展命中，现在给诚实的空
    const CJK_DOC = ["# 安装指南", "运行命令安装依赖。", "# 使用", "调用它即可。"].join("\n");
    expect(search("安袉", CJK_DOC)).toEqual([]);
  });
});

describe("退化输入", () => {
  it("切不出词的 query（空串 / 纯标点）→ 空命中", () => {
    expect(search("")).toEqual([]);
    expect(search("！！，，")).toEqual([]);
  });

  it("无标题降级文档：chunk 桶可搜索，anchorable 为空", () => {
    const prose = "第一段 install 在这里。\n\n第二段继续 install。";
    const idx2 = buildIndex(prose);
    expect(idx2.anchorable.size).toBe(0);
    const hits = runSearch(idx2, "install").hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.docId).toMatch(/^chunk-/);
  });

  it("空文档不抛错、零命中", () => {
    expect(runSearch(buildIndex(""), "anything").hits).toEqual([]);
  });
});

describe("索引侧 unigram 计数与 surrogate 安全（2026-09-26 审查返修）", () => {
  it("单字 tf 按字位各计一次——run 内部字不因 bigram 中转被双计", () => {
    const idx2 = buildIndex(["# 甲", "", "安装指南"].join("\n"));
    const bucket = idx2.docs.find((d) => d.id !== PREAMBLE_DOC_ID)!;
    expect(bucket.tf.get("装")).toBe(1); // 修复前经 bigram 中转时为 2（"安装"与"装指"各拆一份）
    expect(bucket.tf.get("安装")).toBe(1);
    expect(bucket.tf.get("南")).toBe(1);
  });

  it("非 BMP 字不产生孤儿 token：相邻两字查询不假命中不相邻的行", () => {
    const text = ["# A", "𠀀中𠀁", "", "# B", "𠀀𠀁"].join("\n");
    // 修复前第 2 行会被假命中（孤儿 surrogate 使单字"𠀀"/"𠀁"进了行 token 集）；只有第 5 行两字真相邻
    expect(search("𠀀𠀁", text).map((h) => h.line)).toEqual([5]);
  });
});

describe("大小写敏感开关（runSearch caseSensitive，2026-11-16）", () => {
  // 行号：1 标题 / 3 Alpha+beta / 4 只 Alpha / 5 只 beta / 6 Install / 7 install / 8 INSTALL
  const CASE_DOC = [
    "# Cases",
    "",
    "Alpha beta here.",
    "Alpha only here.",
    "beta only here.",
    "Install package.",
    "install package.",
    "INSTALL package.",
  ].join("\n");
  const caseIdx = buildIndex(CASE_DOC);
  const run = (query: string, cs?: boolean) => runSearch(caseIdx, query, cs).hits;

  it("默认（不传）与显式 false 逐字节一致，且保持原有不区分大小写行为", () => {
    expect(runSearch(caseIdx, "install").hits).toEqual(runSearch(caseIdx, "install", false).hits);
    // 不区分大小写：6/7/8 三个大小写变体全命中
    expect(
      run("install")
        .map((h) => h.line)
        .sort((a, b) => a - b),
    ).toEqual([6, 7, 8]);
  });

  it("case_sensitive=true：只有大小写完全一致的行命中，仅大小写不同的行不命中", () => {
    expect(run("Install", true).map((h) => h.line)).toEqual([6]);
    expect(run("install", true).map((h) => h.line)).toEqual([7]);
    expect(run("INSTALL", true).map((h) => h.line)).toEqual([8]);
  });

  it("多词沿用 exact/partial：全含=exact，部分=partial（大小写也须一致）", () => {
    const hits = run("Alpha beta", true);
    const at = (line: number) => hits.find((h) => h.line === line)!.method;
    expect(at(3)).toBe("exact"); // Alpha beta 都在
    expect(at(4)).toBe("partial"); // 只有 Alpha
    expect(at(5)).toBe("partial"); // 只有 beta
  });

  it("case_sensitive=true 关闭 fuzzy：只会被拼写变体命中的查询返回空（默认则命中）", () => {
    // "instal" 与 "install" 编辑距离 1：默认经 fuzzy 命中 6/7/8；case_sensitive 零命中即空
    expect(run("instal").length).toBeGreaterThan(0);
    expect(run("instal", true)).toEqual([]);
  });

  it("CJK 两模式结果一致（无大小写，单字 unigram 行级判定同样生效）", () => {
    const CJK = ["# 安装指南", "运行命令安装依赖。", "# 使用", "调用它即可。"].join("\n");
    const idx = buildIndex(CJK);
    expect(runSearch(idx, "安装", true).hits).toEqual(runSearch(idx, "安装", false).hits);
    expect(runSearch(idx, "装", true).hits).toEqual(runSearch(idx, "装", false).hits);
  });
});

describe("惰性词表填充（lazy: true，按需解耦检索词表与 ICU 词级切词）", () => {
  const buildLazy = (text: string) => {
    const indexed = indexSections(parseStructure(text));
    return buildSearchIndex(indexed.roots, text, buildLineStarts(text), { lazy: true });
  };

  it("lazy=true 仅建行归属与锚点骨架，正则搜索不触发任何分词，词搜索只建 tf 不跑 ICU 词切", () => {
    const lazy = buildLazy(DOC);
    expect(lazy.searchTermsReady).toBe(false);
    expect(lazy.wordTermsReady).toBe(false);
    expect(lazy.docFreq.size).toBe(0);
    expect(lazy.wordDocFreq.size).toBe(0);
    expect(lazy.vocab.size).toBe(0);
    expect(lazy.lineOwner.get(6)).toBe(lazy.lineOwner.get(5));

    // 正则模式只读骨架，两套词表均保持未构建
    const regexHits = runSearch(lazy, "/install/").hits;
    expect(regexHits.map((h) => h.line)).toEqual([4, 6]);
    expect(lazy.searchTermsReady).toBe(false);
    expect(lazy.wordTermsReady).toBe(false);

    // 词检索按需填充 bigram/unigram 词表，但仍不触发 ICU 词级切词
    const termHits = runSearch(lazy, "install").hits;
    expect(termHits).toEqual(runSearch(buildIndex(DOC), "install").hits);
    expect(lazy.searchTermsReady).toBe(true);
    expect(lazy.wordTermsReady).toBe(false);
    expect(lazy.wordDocFreq.size).toBe(0);
  });
});
