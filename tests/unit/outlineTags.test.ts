/**
 * 大纲 tags 单测（DESIGN 20261009 tags切词策略可插拔：top 5、每个 ≤20 码位、按词频降序）。
 * 覆盖：频率排序与同频决胜、候选过滤（标题扣除 / 英文停用词 / df 比率 / 单字 / 纯数字 /
 * CJK 整词虚词黑名单）、20 码位截断、数量上限、空节、词级数据源无碎片假词、buildAllTags 端到端。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex } from "../../src/search/searchIndex.js";
import type { SearchSectionDoc } from "../../src/types.js";
import { buildAllTags, codeWordCounts, isCodeWord, sectionTags } from "../../src/search/outlineTags.js";
import { createIcuTokenizer } from "../../src/util/text/wordTokenizer.js";

const OPTS = { maxTags: 5, maxChars: 20 };
const doc = (wordTf: Record<string, number>): SearchSectionDoc => ({
  id: "s-x",
  lines: [1],
  tf: new Map(),
  wordTf: new Map(Object.entries(wordTf)),
});

describe("排序与上限", () => {
  it("按得分降序取 top N；同分按码元字典序（跨环境确定）", () => {
    const tags = sectionTags(doc({ install: 5, npm: 4, beta: 3, alpha: 3, config: 3 }), new Map(), 3, OPTS);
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
    const tags = sectionTags(doc({ 配置: 3, install: 5, npm: 3 }), new Map([["配置", 3]]), 3, OPTS, new Set(["配置"]));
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

  it("CJK 整词虚词黑名单剔除（裁定 T5 + 2026-12-13 闭类虚词扩充：只拦整词，不按字过滤）", () => {
    const tags = sectionTags(
      doc({ 为什么: 50, 这些: 40, 如果: 30, 一个: 25, 一种: 20, 是否: 18, 需要: 15, 通过: 12, 使用: 10, 安装: 1 }),
      new Map(),
      3,
      OPTS,
    );
    expect(tags).toEqual(["安装"]);
  });

  it("含功能字的词典整词与技术实词/动名词保留（「会议」「可见」「结构」「并发」「降级」均不被误杀）", () => {
    const tags = sectionTags(doc({ 会议: 10, 可见: 10, 结构: 10, 并发: 10, 降级: 10 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["会议", "可见", "并发", "结构", "降级"]);
  });

  it("泛化轻动词过滤（让高频名词与技术概念浮出）", () => {
    const tags = sectionTags(
      doc({ 提供: 50, 包含: 40, 认为: 30, 支持: 25, provide: 20, include: 15, 缓存: 2, 协议: 1 }),
      new Map(),
      3,
      OPTS,
    );
    expect(tags).toEqual(["缓存", "协议"]);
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

  it("温和 TF-IDF：同频时本节更稀缺（df 更小）的专有名词优先，再按码元字典序", () => {
    const df = new Map([
      ["beta", 2], // 2/4 = 0.5，比率闸恰好放行
      ["alpha", 1],
    ]);
    const tags = sectionTags(doc({ beta: 2, alpha: 2 }), df, 4, OPTS);
    expect(tags).toEqual(["alpha", "beta"]); // 稀缺词 alpha（df=1）IDF 更高
  });
});

describe("代码块词降权/剔除（2026-11-22 DESIGN 高重复标题文档适配 §四）", () => {
  /** 判定：代码内占比 ≥ 阈值即代码词；0 占比与无代码区间一律不动 */
  it("占比达阈值即代码词，未达阈值不是", () => {
    expect(isCodeWord({ total: 5, inCode: 5 })).toBe(true); // 1.0
    expect(isCodeWord({ total: 5, inCode: 4 })).toBe(true); // 0.8 恰达阈值
    expect(isCodeWord({ total: 10, inCode: 7 })).toBe(false); // 0.7 < 0.8
    expect(isCodeWord({ total: 5, inCode: 0 })).toBe(false); // 纯正文词：本道不管
    expect(isCodeWord({ total: 0, inCode: 0 })).toBe(false);
  });

  it("剔除档：代码词不进 tags，正文词照旧登顶", () => {
    const counts = new Map([
      ["path", { total: 4, inCode: 4 }],
      ["type", { total: 3, inCode: 3 }],
      ["安装", { total: 3, inCode: 0 }],
    ]);
    const tags = sectionTags(doc({ path: 4, type: 3, 安装: 3 }), new Map(), 3, OPTS, undefined, { counts });
    expect(tags).toEqual(["安装"]);
  });

  it("降权档：代码词仍在，但排在非代码词之后（词频更高也压不住）", () => {
    const counts = new Map([["path", { total: 9, inCode: 9 }]]);
    const tags = sectionTags(doc({ path: 9, 安装: 1 }), new Map(), 3, OPTS, undefined, { counts, drop: false });
    expect(tags).toEqual(["安装", "path"]); // 词频 1 的正文词压过词频 9 的代码词
  });

  it("不给代码分布（老调用点）⇒ 本道整道跳过，行为与之前逐字一致", () => {
    const wordTf = { path: 4, type: 3, 安装: 3 };
    const withCounts = sectionTags(doc(wordTf), new Map(), 3, OPTS, undefined, { drop: true });
    expect(withCounts).toEqual(sectionTags(doc(wordTf), new Map(), 3, OPTS));
    expect(withCounts).toEqual(["path", "type", "安装"]);
  });

  it("不认任何具体词：换一批语言/语料的代码词同样生效", () => {
    // Python 的 args/kwargs、SQL 的 select/from——机制不认识它们，只看"主要出现在代码里吗"
    const counts = new Map([
      ["args", { total: 6, inCode: 6 }],
      ["select", { total: 2, inCode: 2 }],
    ]);
    const tags = sectionTags(doc({ args: 6, select: 2, 参数: 1 }), new Map(), 3, OPTS, undefined, { counts });
    expect(tags).toEqual(["参数"]);
  });

  it("标题回声与五道过滤链先跑，代码块词那道追加在最后（次序不变）", () => {
    // 标题词 ⓪ 先扣；停用词 ① 与单字 ③ 先滤；剩下两个候选再按代码占比处置
    const counts = new Map([
      ["配置", { total: 9, inCode: 9 }],
      ["the", { total: 9, inCode: 9 }],
    ]);
    const tags = sectionTags(doc({ 配置: 9, the: 9, 安: 9, 部署: 1 }), new Map(), 3, OPTS, new Set(["配置"]), {
      counts,
    });
    expect(tags).toEqual(["部署"]);
  });
});

describe("codeWordCounts：逐行分布（与 wordTf 同源）", () => {
  const tk = createIcuTokenizer();
  const docOf = (lines: number[], wordTf: Record<string, number>): SearchSectionDoc => ({
    id: "s-x",
    lines,
    tf: new Map(),
    wordTf: new Map(Object.entries(wordTf)),
  });

  it("同一行里代码区间内的出现算 inCode，区间外的不算", () => {
    // 行 1：`正文 path 与 `path` 行内代码` —— 第一个 path 在正文，第二个在反引号里
    const text = "正文 path 与 `path` 行内代码";
    const codeAt = text.indexOf("`path`");
    const regions = { byLine: new Map([[1, [[codeAt, codeAt + 6] as const]]]) };
    const counts = codeWordCounts(docOf([1], { path: 2 }), regions, () => text, tk);
    expect(counts.get("path")).toEqual({ total: 2, inCode: 1 });
  });

  it("只统计本节拥有的行（别人的行不算进分母）", () => {
    const lines = ["代码行 `npm`", "别的节 `npm` `npm`"];
    const regions = {
      byLine: new Map([
        [1, [[lines[0].indexOf("`npm`"), lines[0].indexOf("`npm`") + 5] as const]],
        [2, [[0, lines[1].length] as const]],
      ]),
    };
    const counts = codeWordCounts(docOf([1], { npm: 1 }), regions, (n) => lines[n - 1], tk);
    expect(counts.get("npm")).toEqual({ total: 1, inCode: 1 }); // 第 2 行的两次没进来
  });

  it("无代码区间 ⇒ 空表（调用方据此整道跳过）", () => {
    expect(codeWordCounts(docOf([1], { npm: 1 }), undefined, () => "npm", tk).size).toBe(0);
  });

  it("出现次数按真实出现算（不因 Set 去重丢掉重复）", () => {
    const text = "npm npm npm";
    const counts = codeWordCounts(
      docOf([1], { npm: 3 }),
      { byLine: new Map([[1, [[0, 11] as const]]]) },
      () => text,
      tk,
    );
    expect(counts.get("npm")).toEqual({ total: 3, inCode: 3 });
  });
});

describe("buildAllTags 端到端（数据源 = wordTf，裁定 T1）", () => {
  it("每个建档桶都有条目；tags 内容与逐节调用一致", () => {
    const text = ["# Alpha", "install install npm", "## Beta", "config config install"].join("\n");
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

describe("min_p 动态截断、孤立 tf=1 门槛与 mdast 短 strong 加权（2026-12-13）", () => {
  it("min_p 截断：主次悬殊时不拿低频词凑满 5 个", () => {
    const tags = sectionTags(doc({ cache: 10, lock: 8, stray1: 2, stray2: 1, stray3: 1 }), new Map(), 3, OPTS);
    expect(tags).toEqual(["cache", "lock"]);
  });

  it("非超短节过滤无加粗的孤立 tf=1 词，但保留短强调加权的 tf=1 代表词", () => {
    const filler = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`noise${i}`, 1]));
    const tags = sectionTags(doc({ ...filler, protocol: 2, sentinel: 1 }), new Map(), 3, OPTS, undefined, {
      strongWords: new Set(["sentinel"]),
    });
    expect(tags).toEqual(["protocol", "sentinel"]);
  });

  it("端到端 mdast：短 **加粗** 概念（≤12 码点）获加权，整句加粗（>12 码点）不获加权", () => {
    const filler = Array.from({ length: 24 }, (_, i) => `filler${i}`).join(" ");
    const text = [
      "# 设计",
      "## 并发控制",
      `cache cache protocol protocol ${filler} **sentinel** **this whole bolded sentence exceeds twelve characters with slogan**`,
      "## 其他",
      "cache protocol cache protocol",
      "## 附录",
      "metrics logs",
      "## 结语",
      "summary notes",
    ].join("\n");
    const parsed = parseStructure(text);
    const p = indexSections(parsed);
    const idx = buildSearchIndex(p.roots, text, buildLineStarts(text), {
      codeSpans: parsed.codeSpans,
      strongSpans: parsed.strongSpans,
    });
    const tags = buildAllTags(idx, OPTS).get("s-设计--并发控制") ?? [];
    expect(tags).toContain("sentinel");
    expect(tags).not.toContain("slogan");
  });

  it("十六进制哈希与 URL 协议骨架词过滤，同时保留 0x 错误码与常见技术标识", () => {
    const tags = sectionTags(
      doc({
        "078babd7": 10,
        "59495dbfa5359e83cc49": 10,
        "918e22f": 10,
        https: 10,
        http: 10,
        www: 10,
        "0xc0000005": 3,
        utf8: 3,
        base64: 3,
        sha256: 3,
      }),
      new Map(),
      3,
      OPTS,
    );
    expect(tags).toEqual(["0xc0000005", "base64", "sha256", "utf8"]);
  });

  it("端到端 mdast urlSpans：扣除链接与图片目标 URL 噪声，保留可见链接文本与正文词", () => {
    const text = [
      "# 音频攻击",
      "## 演示",
      "![动图封面](../_images/59/59495dbfa5359e83cc49.jpg)",
      "[](https://vdn3.vzuu.com/HD/b01319e6-f6c9.mp4?auth_key=abc&c=avc.0.0)",
      "[开源仓库](https://github.com/example/demo?token=xyz)",
      "波形 波形 频率 频率",
      "",
      "[ref]: https://cdn.example.com/static/banner.webp",
    ].join("\n");
    const parsed = parseStructure(text);
    const p = indexSections(parsed);
    const idx = buildSearchIndex(p.roots, text, buildLineStarts(text), {
      codeSpans: parsed.codeSpans,
      strongSpans: parsed.strongSpans,
      urlSpans: parsed.urlSpans,
    });
    const tags = buildAllTags(idx, OPTS).get("s-音频攻击--演示") ?? [];
    expect(tags).toContain("波形");
    expect(tags).toContain("频率");
    for (const noise of ["auth_key", "avc", "vzuu", "mp4", "jpg", "webp", "token", "cdn"]) {
      expect(tags).not.toContain(noise);
    }
  });

  it("全节均为 tf=1 的扁平清单节不剃空（仅在存在 tf>=2 或加粗锚点时才过滤普通 tf=1）", () => {
    const checklist = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`item_${i}`, 1]));
    const tags = sectionTags(doc(checklist), new Map(), 3, OPTS);
    expect(tags).toHaveLength(5);
  });
});
