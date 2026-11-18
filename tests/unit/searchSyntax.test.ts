/**
 * 语法检索 / 正则检索 / rank=structure 的行为单测（DESIGN 20261118 §二-§四）。
 * 覆盖：-排除 / +必需 / 全+即 exact / field 行分类 / http 不误判 / 正则逐行命中 /
 * 默认无语法逐字节回归 / rank=structure 的 term 排序提升与正则节深度排序。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, runSearch } from "../../src/search/searchIndex.js";

const buildIndex = (text: string) => {
  const parse = parseStructure(text);
  const idx = buildSearchIndex(indexSections(parse).roots, text, buildLineStarts(text));
  idx.frontmatterRange = parse.frontmatterRange; // 与 router.buildParsedDoc 同款回填
  return idx;
};
const lines = (text: string, query: string, rank?: "bm25" | "structure") =>
  runSearch(buildIndex(text), query, false, rank).hits.map((h) => h.line);

// 行号：1 # 指南 / 2 本页 install 介绍 / 3 ## 安装 / 4 使用 install 命令 / 5 ## 配置 / 6 配置 install 参数
const DOC = ["# 指南", "本页 install 介绍。", "## 安装", "使用 install 命令。", "## 配置", "配置 install 参数。"].join(
  "\n",
);

const FM_DOC = ["---", "title: sample", "zqxy: 甲乙丙", "---", "", "# 正文", "正文内容 甲乙丙"].join("\n");

describe("term 模式：排除 / 必需 / 字段", () => {
  it("默认无语法查询与显式 bm25 逐字节一致（回归钉）", () => {
    expect(runSearch(buildIndex(DOC), "install").hits).toEqual(
      runSearch(buildIndex(DOC), "install", false, "bm25").hits,
    );
  });

  it("-词 排除：丢弃含该词的行", () => {
    // install 出现在 2/4/6；行 6 还含“配置”，排除后只剩 2/4
    expect(lines(DOC, "install -配置")).toEqual([2, 4]);
  });

  it("+词 必需：只回同时含全部必需词的行，且标 exact", () => {
    const hits = runSearch(buildIndex(DOC), "+install +命令").hits;
    expect(hits.map((h) => h.line)).toEqual([4]);
    expect(hits.every((h) => h.method === "exact")).toBe(true);
  });

  it("全 + 等价 exact：只回含全部词的行（治 partial 洪水）", () => {
    // 行 4/6 都含 install，但只有行 4 同时含“命令”
    expect(lines(DOC, "+install +命令")).toEqual([4]);
    // 对照：不带 + 的多词查询会命中只含部分词的行（partial）
    expect(runSearch(buildIndex(DOC), "install 命令").hits.some((h) => h.method === "partial")).toBe(true);
  });

  it("body: 只命中正文行，title: 只命中标题行", () => {
    expect(lines(DOC, "body:install")).toEqual([2, 4, 6]);
    // install 不在任何标题行
    expect(lines(DOC, "title:install")).toEqual([]);
    expect(lines(DOC, "title:指南")).toEqual([1]);
  });

  it("tag 行 = frontmatter 区间：tag: 只命中 frontmatter 行", () => {
    const idx = buildIndex(FM_DOC);
    const hits = runSearch(idx, "tag:甲乙丙").hits;
    expect(hits.map((h) => h.line)).toEqual([3]);
    expect(runSearch(idx, "body:甲乙丙").hits.map((h) => h.line)).toEqual([7]);
  });

  it("http://x 不被误判为字段：按普通词命中", () => {
    const doc = "# A\n访问 http://x 即可。";
    expect(lines(doc, "http://x")).toEqual([2]);
  });
});

describe("正则模式：逐行命中", () => {
  it("/pattern/i 命中正确，方法标 regex", () => {
    const hits = runSearch(buildIndex(DOC), "/INST\\w*/i").hits;
    expect(hits.map((h) => h.line)).toEqual([2, 4, 6]);
    expect(hits.every((h) => h.method === "regex")).toBe(true);
  });

  it("不跨行：跨行片段不命中", () => {
    const doc = "# A\nfoo\nbar";
    // 行内没有 foo…bar 连写，逐行 test 不该命中
    expect(runSearch(buildIndex(doc), "/foo.*bar/").hits).toEqual([]);
  });
});

describe("rank=structure", () => {
  // 行号：1 # Install(depth1) / 2 body / 3 ## Install(depth2) / 4 body
  const RANK_DOC = ["# Install", "install body", "## Install", "install body"].join("\n");

  it("term 模式：title 行命中上浮，层级越浅奖励越高；默认 bm25 顺序不变", () => {
    expect(lines(RANK_DOC, "install")).toEqual([1, 2, 3, 4]);
    // 结构奖励后：浅层标题行 1 最前，深层标题行 3 次之，body 行按原序
    expect(lines(RANK_DOC, "install", "structure")).toEqual([1, 3, 2, 4]);
  });

  it("正则模式：structure 按节深度浅→深再行号，默认按行号升序", () => {
    // 1 # A(depth1) / 2 a x / 3 ## B(depth2) / 4 b x / 5 # C(depth1) / 6 c x
    const doc = ["# A", "a x", "## B", "b x", "# C", "c x"].join("\n");
    expect(lines(doc, "/x/")).toEqual([2, 4, 6]);
    expect(lines(doc, "/x/", "structure")).toEqual([2, 6, 4]);
  });
});
