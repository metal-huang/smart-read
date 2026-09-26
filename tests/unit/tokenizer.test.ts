/**
 * 词法切分单测。2026-09-26 审查返修钉死两条：
 * ①bigram 滑窗按码位切——非 BMP（Han 扩展区）字是 surrogate 对，按 UTF-16 码元 slice 会切成孤儿 token；
 * ②索引侧 unigram 按字位各计一次——经 bigram 中转拆字会让 run 内部字被双计、边界字单计。
 */
import { describe, expect, it } from "vitest";
import { tokenize, tokenizeForIndex } from "../../src/search/tokenizer.js";

/** 孤立代理 halves（高位不在前、低位不在后的非法序列） */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("CJK bigram 滑窗", () => {
  it("BMP 区间双字滑窗 + 英文小写归一", () => {
    expect(tokenize("安装指南 npm Install")).toEqual(["安装", "装指", "指南", "npm", "install"]);
  });

  it("非 BMP 字按码位切：产出的 bigram 是真相邻对，无孤儿 surrogate", () => {
    const tokens = tokenize("𠀀𠀁𠀂"); // U+20000–U+20002，三字皆为 surrogate 对
    expect(tokens).toEqual(["𠀀𠀁", "𠀁𠀂"]);
    for (const t of tokens) expect(t).not.toMatch(LONE_SURROGATE);
  });

  it("非 BMP 与 BMP 混合 run 同样安全", () => {
    const tokens = tokenize("中𠀀文");
    expect(tokens).toEqual(["中𠀀", "𠀀文"]);
    for (const t of tokens) expect(t).not.toMatch(LONE_SURROGATE);
  });
});

describe("索引侧分词（tokenizeForIndex）", () => {
  it("CJK run 的组成单字按字位各计一次（内部字不双计）", () => {
    expect(tokenizeForIndex("安装指南")).toEqual(["安装", "装指", "指南", "安", "装", "指", "南"]);
  });

  it("单字 run 不重复产", () => {
    expect(tokenizeForIndex("装")).toEqual(["装"]);
  });

  it("英文词不带 unigram 伴生物", () => {
    expect(tokenizeForIndex("npm 安装")).toEqual(["npm", "安装", "安", "装"]);
  });
});
