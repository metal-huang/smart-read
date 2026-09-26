/** BM25 打分与 fuzzy 扩展单测（DESIGN M4 search §5，裁定 3：k1=1.2, b=0，两层不混合）。 */
import { describe, expect, it } from "vitest";
import { BM25_K1, bm25Score, editDistance, fuzzyExpand, idf, maxEditsFor } from "../../src/search/bm25.js";

describe("idf", () => {
  it("df 越小 idf 越大，且恒正（经典 Robertson 式在 df > N/2 会变负，必须避开）", () => {
    expect(idf(10, 1)).toBeGreaterThan(idf(10, 5));
    expect(idf(10, 5)).toBeGreaterThan(0);
    expect(idf(10, 10)).toBeGreaterThan(0);
  });
});

describe("bm25Score", () => {
  const corpus = {
    docFreq: new Map([
      ["install", 2],
      ["npm", 1],
    ]),
    docCount: 3,
  };

  it("同词 tf 越高分越高，但饱和上界是 (k1+1) 倍 idf", () => {
    const rare = bm25Score(["install"], new Map([["install", 1]]), corpus);
    const frequent = bm25Score(["install"], new Map([["install", 3]]), corpus);
    const saturated = bm25Score(["install"], new Map([["install", 1000]]), corpus);
    expect(frequent).toBeGreaterThan(rare);
    expect(saturated).toBeLessThanOrEqual((BM25_K1 + 1) * idf(3, 2) + 1e-9);
  });

  it("多词查询可叠加；稀有词（df 小）权重更大", () => {
    const tf = new Map([
      ["install", 1],
      ["npm", 1],
    ]);
    const both = bm25Score(["install", "npm"], tf, corpus);
    const onlyInstall = bm25Score(["install"], tf, corpus);
    const onlyNpm = bm25Score(["npm"], tf, corpus);
    expect(both).toBeCloseTo(onlyInstall + onlyNpm, 10);
    expect(onlyNpm).toBeGreaterThan(onlyInstall); // npm df=1 < install df=2
  });

  it("文档里没有的词不贡献分数；df 表缺词时不抛错", () => {
    expect(bm25Score(["ghost"], new Map(), corpus)).toBe(0);
    const empty = { docFreq: new Map<string, number>(), docCount: 3 };
    expect(Number.isFinite(bm25Score(["ghost"], new Map([["ghost", 1]]), empty))).toBe(true);
  });
});

describe("editDistance", () => {
  it("基本情形", () => {
    expect(editDistance("", "")).toBe(0);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("abc", "abc")).toBe(0);
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("CJK 按码位算，不按 UTF-16 码元切半", () => {
    expect(editDistance("安装", "安裝")).toBe(1);
    expect(editDistance("装", "安装")).toBe(1);
  });
});

describe("maxEditsFor", () => {
  it("≤4 码位 1 编辑，更长 2 编辑", () => {
    expect(maxEditsFor("abcd")).toBe(1);
    expect(maxEditsFor("abcde")).toBe(2);
    expect(maxEditsFor("安装")).toBe(1);
  });
});

describe("fuzzyExpand", () => {
  it("找到拼写变体，且不含查询词自身", () => {
    const vocab = new Set(["install", "installed", "npm", "config"]);
    expect(fuzzyExpand("instal", vocab)).toEqual(["install"]);
  });

  it("首码位闸：首字母不同的近形词不扩展（剪短词爆炸）", () => {
    expect(fuzzyExpand("instal", new Set(["xinstal"]))).toEqual([]);
  });

  it("CJK 词一律不扩展（2026-09-27 裁定②：编辑距离邻域对中文是另一个词，不是拼写变体）", () => {
    expect(fuzzyExpand("安装", new Set(["安装", "安置"]))).toEqual([]);
    expect(fuzzyExpand("限琉", new Set(["限流"]))).toEqual([]);
  });

  it("单字不扩展（1 编辑邻域等于半个字表；CJK 单字命中由索引 unigram 承担）", () => {
    expect(fuzzyExpand("装", new Set(["安", "妆"]))).toEqual([]);
  });

  it("超过 cap 截断且确定性：距离升序、同距字典序", () => {
    const vocab = new Set(Array.from({ length: 12 }, (_, i) => `abc${String.fromCharCode(97 + i)}`));
    const first = fuzzyExpand("abca", vocab);
    expect(first.length).toBe(10);
    expect(fuzzyExpand("abca", vocab)).toEqual(first);
    expect([...first]).toEqual([...first].sort());
  });
});
