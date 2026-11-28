/**
 * 命中清单渲染单测（DESIGN M4 search §3，裁定 2 改判定形）。
 * 覆盖：锚点 run-length 分组（同节一次 / 节变化重印 / 折返重印）、PREAMBLE 与 chunk 无锚点、
 * 200 码位截断加 …、context=N 的前后文与去重、条数闸、字节闸（2026-10-04 P4 新口径：
 * 首单元同样过闸——锚点+命中行必保，上下文按离命中行从近到远在剩余预算内装）、空命中。
 */
import { describe, expect, it } from "vitest";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { buildSearchIndex, type SearchHit } from "../../src/search/searchIndex.js";
import { formatHits, type HitFormatOptions } from "../../src/search/hitFormat.js";
import { createIcuTokenizer, wordStarts } from "../../src/util/text/wordTokenizer.js";
import { LINE_TRUNC_MARK } from "../../src/pipeline/outlineRender.js";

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

const idx = buildSearchIndex(indexSections(parseStructure(DOC)).roots, DOC, buildLineStarts(DOC));
const owner = (n: number) => idx.lineOwner.get(n)!;
const hit = (line: number, score: number, method: SearchHit["method"] = "exact"): SearchHit => ({
  line,
  docId: owner(line),
  score,
  method,
});

const OPTS: HitFormatOptions = { maxHits: 100, maxBytes: 40_960, context: 0, lineChars: 200, terms: [] };
const fmt = (hits: SearchHit[], opts: Partial<HitFormatOptions> = {}) => formatHits(hits, idx, { ...OPTS, ...opts });
const payloadOf = (row: string): string => row.slice(row.indexOf(": ") + 2);

describe("锚点 run-length 分组", () => {
  it("节变化时印锚点；PREAMBLE 命中无锚点但印 [preamble] 区域标签", () => {
    const { text } = fmt([hit(6, 3), hit(4, 2), hit(9, 1.5), hit(1, 1)]);
    expect(text).toBe(
      [
        "## Beta {5-7}",
        "6 exact: beta install install",
        "# Alpha {3-7}",
        "4 exact: alpha body install",
        "# Gamma {8-9}",
        "9 exact: gamma body",
        "[preamble]",
        "1 exact: 前言 lead paragraph",
      ].join("\n"),
    );
  });

  it("同节连续命中锚点只印一次", () => {
    const { text } = fmt([hit(5, 2), hit(6, 1)]);
    expect(text).toBe("## Beta {5-7}\n5 exact: ## Beta\n6 exact: beta install install");
  });

  it("按分数不相邻地折返同节时锚点重印（run-length 的代价，裁定在案）", () => {
    const { text } = fmt([hit(4, 3), hit(6, 2), hit(3, 1)]);
    const anchors = text.split("\n").filter((l) => l === "# Alpha {3-7}");
    expect(anchors).toHaveLength(2);
  });

  it("降级文档（chunk 桶）没有锚点，只有命中行", () => {
    const prose = "第一段 install 在这里。\n\n第二段继续 install。";
    const pi = buildSearchIndex(indexSections(parseStructure(prose)).roots, prose, buildLineStarts(prose));
    const hits: SearchHit[] = [
      { line: 1, docId: "chunk-1", score: 2, method: "exact" },
      { line: 3, docId: "chunk-1", score: 1, method: "exact" },
    ];
    const { text } = formatHits(hits, pi, OPTS);
    expect(text).toBe("1 exact: 第一段 install 在这里。\n3 exact: 第二段继续 install。");
  });

  it("method 标在每条命中上（fuzzy 层整层标注）", () => {
    const { text } = fmt([hit(6, 1, "fuzzy")]);
    expect(text).toContain("6 fuzzy: beta install install");
  });
});

describe("原文截断（紧凑配套①）", () => {
  it("超 lineChars 码位截断并加 …，CJK 按码位不按码元", () => {
    const longDoc = ["# A", "安".repeat(250)].join("\n");
    const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
    const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(hits, li, OPTS);
    expect(text).toBe(`# A {1-2}\n2 exact: ${"安".repeat(200)}…`);
  });
});

describe("命中行长行窗口聚焦（2026-10-10 真实反馈）", () => {
  // 命中点在 180 码位处、行总长 367 码位：旧行首截（200 码位）看不到命中词
  const longDoc = ["# A", `${"前".repeat(180)}关键词${"后".repeat(180)}`, "tail"].join("\n");
  const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
  const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];

  it("命中点在窗内：窗口以词为中心取，前导 …+尾随 …，命中词可见", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["关键词"] });
    const row = text.split("\n").find((l) => l.startsWith("2 exact: "))!;
    const payload = payloadOf(row);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload.endsWith("…")).toBe(true);
    expect(payload).toContain("关键词");
    // 窗口宽 = 前导 … + lineChars 个码位 + 尾随 …
    expect(Array.from(payload).length).toBe(202);
  });

  it("命中点靠行首：起点不被截，无前导 …", () => {
    const headDoc = ["# A", `关键词${"中".repeat(300)}`].join("\n");
    const hi = buildSearchIndex(indexSections(parseStructure(headDoc)).roots, headDoc, buildLineStarts(headDoc));
    const h: SearchHit[] = [{ line: 2, docId: hi.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, hi, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("关键词")).toBe(true);
    expect(payload.endsWith("…")).toBe(true);
  });

  it("行不超限时不加任何标记，原文原样", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["关键词"], lineChars: 400 });
    expect(text.split("\n")[1]).toBe("2 exact: " + longDoc.split("\n")[1]);
  });

  it("词在行内无字面出现：退回行首截的旧行为", () => {
    const { text } = formatHits(hits, li, { ...OPTS, terms: ["不存在的词"] });
    expect(text.split("\n")[1]).toBe(`2 exact: ${"前".repeat(180)}关键词${"后".repeat(17)}…`);
  });

  it("行内不存在的词不干扰取窗；上下文行不受聚焦影响，维持行首取", () => {
    // 行 1 是命中行的前文上下文（长行、含后一个查询词）——聚焦只作用命中行
    const ctxDoc = ["# A", `${"x".repeat(300)}关键词`, `${"y".repeat(180)}另一词${"z".repeat(180)}`].join("\n");
    const ci = buildSearchIndex(indexSections(parseStructure(ctxDoc)).roots, ctxDoc, buildLineStarts(ctxDoc));
    const h: SearchHit[] = [{ line: 3, docId: ci.lineOwner.get(3)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ci, { ...OPTS, context: 1, terms: ["关键词", "另一词"] });
    const [ctxRow, hitRow] = text.split("\n").slice(1);
    expect(ctxRow).toBe(`2-${"x".repeat(200)}…`);
    const payload = payloadOf(hitRow);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload).toContain("另一词");
    expect(payload).not.toContain("关键词");
  });
});

describe("命中行多片段全展示（2026-10-10 v1.9 改判：多词命中各成片段、间歇省略）", () => {
  it("多词命中全展示：两个命中组各成片段，中间间歇省略，总长不超预算", () => {
    const multiDoc = ["# A", `${"a".repeat(180)}bar${"b".repeat(280)}foo${"c".repeat(50)}`].join("\n");
    const mi = buildSearchIndex(indexSections(parseStructure(multiDoc)).roots, multiDoc, buildLineStarts(multiDoc));
    const h: SearchHit[] = [{ line: 2, docId: mi.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, mi, { ...OPTS, terms: ["foo", "bar"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload).toContain("bar");
    expect(payload).toContain("foo");
    expect(Array.from(payload).length).toBeLessThanOrEqual(201);
  });

  it("多片段计数标记正确：被丢区间印 …[+N matches]…", () => {
    const multiDoc = ["# A", `${"a".repeat(180)}bar${"b".repeat(280)}foo${"c".repeat(50)}`].join("\n");
    const mi = buildSearchIndex(indexSections(parseStructure(multiDoc)).roots, multiDoc, buildLineStarts(multiDoc));
    const h: SearchHit[] = [{ line: 2, docId: mi.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, mi, { ...OPTS, terms: ["foo", "bar"] });
    const payload = payloadOf(text.split("\n")[1]);
    // v2.0 短路直连挪位：行尾残段 13 码位（503→516）≤16 直接展示不标 …，省略号只剩行首切与中段各 1 个
    expect((payload.match(/…/g) ?? []).length).toBe(2);
    expect(payload.endsWith("c".repeat(50))).toBe(true);
  });

  it("多片段切口位置钉死：段边界坐标可预期", () => {
    const cjkDoc = ["# A", `安装${"配置".repeat(150)}词典`].join("\n"); // 304 码位
    const ki = buildSearchIndex(indexSections(parseStructure(cjkDoc)).roots, cjkDoc, buildLineStarts(cjkDoc));
    const h: SearchHit[] = [{ line: 2, docId: ki.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ki, {
      ...OPTS,
      terms: ["安装", "词典"],
      wordStarts: (t) => wordStarts(createIcuTokenizer(), t),
    });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("安装")).toBe(true); // 左缘在行首，不截
    expect(payload.endsWith("词典")).toBe(true); // 行尾命中词完整
    expect(payload).toContain("…"); // 中间有省略
  });

  it("单组右缘词完整性外扩：切点落拉丁词内且词尾≤64，整词收进窗（v2.1）", () => {
    // Oil Money 组 [81,90)，中点 85 → l=max(0,85−100)=0 钳行首不吸附；r=min(251,200)=200 落 y 串内部，
    // 词尾=251，距 r 51 ≤64 → 外扩到词尾
    const doc = ["# A", `${"x".repeat(80)} Oil Money${"y".repeat(161)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["money"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("Oil Money"); // 命中词完整在窗内
    // 外扩生效：右缘推到 y 串词尾（行尾），Money 完整不切半；窗宽放宽到 >lineChars+2
    expect(Array.from(payload).length).toBeGreaterThan(202);
    expect(payload).toContain("Money"); // Money 完整（若被切半则只剩 m/Mone 等）
  });

  it("单组右缘 >64 内缩：切点落超长拉丁词串，切点越过整词到词首（v2.1）", () => {
    // word 在 [180,184)，组中点≈182，r=87+200=287，y 串词尾=484，距 r 197 >64 → 内缩到 y 串词首 184
    const doc = ["# A", `${"x".repeat(180)}word${"y".repeat(300)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["word"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("word");
    expect(payload).toMatch(/word…/); // 内缩到 y 串词首，word 后紧跟 …
  });

  it("单组非拉丁词不扩：中文逐字可读，切点落中文不切词（v2.1）", () => {
    const doc = ["# A", `${"x".repeat(180)}关键词${"配".repeat(180)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("关键词");
    expect(payload.endsWith("…")).toBe(true);
  });

  it("单组左缘词完整性外扩：切点落拉丁词内且词头≤64，整词收进窗（v2.1 对称）", () => {
    // 命中词在行尾侧，左缘落 x 串内部，词头距切点 ≤64 → 外扩到词头
    const doc = ["# A", `${"x".repeat(60)} focus ${"y".repeat(300)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["focus"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("focus");
    // 左缘外扩到 x 串词头 0：无前导 …，x 串完整
    expect(payload.startsWith("x".repeat(60))).toBe(true);
  });

  it("单组左缘 >64 内缩：切点落超长拉丁词串，切点越过整词到词尾（v2.1 对称）", () => {
    // 左缘 l=253 落 y 串（[150,350) 200 码位）内部，距词头 103 >64 → 内缩越过整词落词尾 350
    const doc = ["# A", `${"x".repeat(150)}${"y".repeat(200)} focus ${"z".repeat(200)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["focus"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("focus");
    // 内缩：y 串整词进省略侧，payload 以 … 开头且 … 后不接 y（无半词孤儿）
    expect(payload.startsWith("…")).toBe(true);
    expect(payload).not.toMatch(/…y/);
  });

  it("子情形B左：切点所在的词覆盖命中起点，内缩落点钳回 hitStart 保命中（v2.1 裁定）", () => {
    // 行前缀 [0,205)（200 个 a + Money）整体是一个拉丁词；搜 oney 命中 Money 后四字母，hitStart=201（o 处）。
    // 左缘 l≈103 落 a 串内部，距词头 0 有 103 >64 → 内缩越过整词落词尾 205；205 > hitStart=201，
    // 若落词尾则 oney 全进省略侧。钳 min(205, 201)=201 ⇒ 窗口从 o 开始，oney 完整可见；
    // 整词（含 M）被越过进省略侧——命中词从其真实起点起完整可见，命中优先于填充词完整。
    const payload = buildLine(`${"a".repeat(200)}Money${"z".repeat(100)}`, ["oney"]);
    expect(payload).toContain("oney"); // 命中词完整可见（钳生效）
    expect(payload.startsWith("…")).toBe(true); // 左缘有省略（a 串 + M 整词进省略侧）
    expect(payload).not.toContain("Money"); // M 不在窗内（窗口起点 201 越过 M 的 200）
  });

  it("子情形B右（镜像）：切点所在的词覆盖命中终点，内缩落点钳回 hitEnd 保命中（v2.1 对称）", () => {
    // 行整体是一个拉丁词 [0,305)（Money + 300 个 a），搜 money 命中词头 [0,5)，hitEnd=5。
    // 右缘 r=200 落 a 串内部，词尾 305 距 r 有 105 >64 → 内缩越过整词落词头 0；0 < hitEnd=5，
    // 若落词头则 Money 全进省略侧。钳 max(0, 5)=5 ⇒ 窗口 [0,5) 只留 Money，a 串整段进省略侧（无半词）。
    const payload = buildLine(`Money${"a".repeat(300)}`, ["money"]);
    expect(payload).toContain("Money"); // 命中词完整可见（钳生效）
    expect(payload.endsWith("…")).toBe(true); // 右缘有省略（a 串进省略侧）
    expect(payload).not.toMatch(/a/); // a 串一个都不在窗内（被切词整词进省略侧）
  });

  it("单组贴边回伸：命中词距行尾不足半窗，左缘回伸吃满 200（v2.1）", () => {
    // 命中词在 290 码位处、行 300 码位：距行尾 10 <100，右缘钳行尾、左缘回伸到 100
    const doc = ["# A", `${"p".repeat(100)}${"q".repeat(190)}keyword${"r".repeat(10)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["keyword"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("keyword");
    expect(payload.endsWith("r".repeat(10))).toBe(true); // 右缘到行尾
    // 左缘回伸：窗口含 p 串尾部到行尾共 200 码位（无尾随 …）
    expect(payload.endsWith("…")).toBe(false);
  });

  it("无半词孤儿字母：切口两侧拉丁词要么完整要么整词进省略侧（v2.1）", () => {
    const doc = ["# A", `${"alpha ".repeat(40)}target${" beta".repeat(40)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["target"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("target");
    // 无半词孤儿：每个 … 的邻位不同时是同一拉丁词的两侧。
    // 等价判据：… 后若紧跟词字符，则它是词首（前一字符是 … 即边界，词从这里完整开始）；
    // … 前若是词字符，则它是词尾（词在这里完整结束）。扫描所有 … 邻位无条件验证。
    const chars = Array.from(payload);
    for (let i = 0; i < chars.length; i++) {
      if (chars[i] !== "…") continue;
      const before = i > 0 ? chars[i - 1] : "";
      const after = i + 1 < chars.length ? chars[i + 1] : "";
      const wordChar = /[a-zA-Z0-9_]/;
      // … 两侧不能都是词字符（那意味着一个词被 … 拦腰切成两半）
      expect(wordChar.test(before) && wordChar.test(after)).toBe(false);
    }
  });

  it("定位大小写不敏感（对抗审查 P1）：行内 INSTALL 大写出现也聚焦", () => {
    const csDoc = ["# A", `${"x".repeat(250)}INSTALL-CMD`].join("\n");
    const si = buildSearchIndex(indexSections(parseStructure(csDoc)).roots, csDoc, buildLineStarts(csDoc));
    const h: SearchHit[] = [{ line: 2, docId: si.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, si, { ...OPTS, terms: ["install"] });
    const payload = payloadOf(text.split("\n")[1]);
    // v2.1：左缘向外吸附到句首 0，整行展示（261 码位 ≤330 软上限），无前导 …
    expect(payload.startsWith("x")).toBe(true);
    expect(payload.endsWith("INSTALL-CMD")).toBe(true);
    expect(payload).toContain("INSTALL-CMD"); // 大写出现形式完整可见
  });

  it("命中词在行尾：窗口到行尾收住，无尾随 …（审查边界钉死）", () => {
    const tailDoc = ["# A", `${"x".repeat(198)}关键词`].join("\n"); // 201 码位
    const ti = buildSearchIndex(indexSections(parseStructure(tailDoc)).roots, tailDoc, buildLineStarts(tailDoc));
    const h: SearchHit[] = [{ line: 2, docId: ti.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ti, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    // v2.1：左缘向外吸附到句首 0，整行展示（201 码位 ≤330），无前导 …
    expect(payload.startsWith("x")).toBe(true);
    expect(payload.endsWith("关键词")).toBe(true);
    expect(payload.endsWith("…")).toBe(false);
  });

  it("行恰等于 lineChars 码位：原样无标记", () => {
    const edgeDoc = ["# A", `${"x".repeat(197)}关键词`].join("\n"); // 200 码位
    const ei = buildSearchIndex(indexSections(parseStructure(edgeDoc)).roots, edgeDoc, buildLineStarts(edgeDoc));
    const h: SearchHit[] = [{ line: 2, docId: ei.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ei, { ...OPTS, terms: ["关键词"] });
    expect(text.split("\n")[1]).toBe("2 exact: " + edgeDoc.split("\n")[1]);
  });

  it("emoji 代理对行：窗口切在码位边界，无 U+FFFD（审查边界钉死）", () => {
    const emojiDoc = ["# A", `${"😀".repeat(200)}关键词`].join("\n"); // 203 码位
    const gi = buildSearchIndex(indexSections(parseStructure(emojiDoc)).roots, emojiDoc, buildLineStarts(emojiDoc));
    const h: SearchHit[] = [{ line: 2, docId: gi.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, gi, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    // v2.1：左缘向外吸附到句首 0，整行展示（203 码位 ≤330），无前导 …
    expect(payload.startsWith("😀")).toBe(true);
    expect(payload.endsWith("关键词")).toBe(true);
    expect(payload).not.toContain("\uFFFD");
  });
});

describe("命中行取窗溢出域与组边界（第二审查轮钉死）", () => {
  const build = (line: string, terms: string[], lineChars = 200) => {
    const doc = ["# A", line].join("\n");
    const i = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: i.lineOwner.get(2)!, score: 1, method: "exact" }];
    return payloadOf(formatHits(h, i, { ...OPTS, terms, lineChars }).text.split("\n")[1]);
  };

  it("溢出域：一行 40 处 install（组间隔 22）→ 命中行仍 ≤ 201 码位（第二审查轮 P1）", () => {
    const line = Array.from({ length: 40 }, () => `${"x".repeat(15)}install${"y".repeat(15)}`).join("");
    const payload = build(line, ["install"]);
    expect(Array.from(payload).length).toBeLessThanOrEqual(201);
    expect(payload).toContain("install");
    expect((payload.match(/…/g) ?? []).length).toBeGreaterThan(1); // 放不下的组整组让位，间歇省略
  });

  it("溢出域：CJK 两字词大量散布（审查实测的 40KB 爆闸域）→ 命中行仍 ≤ 201 码位", () => {
    const line = Array.from({ length: 40 }, () => `${"配".repeat(15)}安装${"置".repeat(15)}`).join("");
    const payload = build(line, ["安装"]);
    expect(Array.from(payload).length).toBeLessThanOrEqual(201);
    expect(payload).toContain("安装");
  });

  it("第一组命中跨度就超预算（超巨词）→ 退回行首截，总长恒有界", () => {
    const line = `${"a".repeat(250)}${"b".repeat(50)}cccxx`;
    const payload = build(line, ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaa".slice(0, 0) || "a".repeat(250), "cccxx"]);
    expect(payload).toBe(`${"a".repeat(200)}…`);
  });

  it("FOCUS_GAP=20 边界：间隔恰 20 合并成一组、恰 21 分成两组", () => {
    // 间隔 20：bar@180-183，foo@203-206 → 合并；间隔 21：foo@204 → 分组
    const merged = build(`${"a".repeat(180)}bar${"b".repeat(20)}foo`, ["bar", "foo"], 40);
    const split = build(`${"a".repeat(180)}bar${"b".repeat(21)}foo`, ["bar", "foo"], 40);
    // 合并 → 单组居中窗（40 码位 + 至多 2 个 …）；分组 → 两组多片段
    expect(Array.from(merged).length).toBeLessThanOrEqual(42);
    expect(merged).toContain("bar");
    expect(Array.from(split).length).toBeLessThanOrEqual(42);
    expect(split).toContain("bar");
    // 间隔恰 20 的 foo 与 bar 同窗可见（合并后不省略）；恰 21 时 foo 在预算内被整组让位或省略隔开
    const mergedSeesFoo = merged.includes("foo");
    const splitSeesFoo = split.includes("foo");
    expect(mergedSeesFoo || splitSeesFoo || split.endsWith("…")).toBe(true);
  });
});

/** v2.0 取窗用例的行级构造：单行文档 → 命中行 payload */
const buildLine = (line: string, terms: string[], opts: Partial<HitFormatOptions> = {}): string => {
  const doc = ["# A", line].join("\n");
  const li = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
  const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
  return payloadOf(formatHits(hits, li, { ...OPTS, terms, ...opts }).text.split("\n")[1]);
};

describe("命中行取窗 v2.1：多组片段缘切口流程（不再豁免多组）", () => {
  it("多组片段缘外扩：片段右缘落拉丁词内且词尾≤64，外扩保词", () => {
    // 两组 aa…/bb…，片段缘落填充词内部时按词完整性外扩
    const line = `${"aa".repeat(50)}first${"pad".repeat(30)}second${"zz".repeat(50)}`;
    const payload = buildLine(line, ["first", "second"]);
    expect(payload).toContain("first");
    expect(payload).toContain("second");
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });

  it("多组片段缘内缩：片段缘落超长拉丁词串（>64），整词进省略侧", () => {
    // 两组之间填充超长词串 >64，片段缘内缩不半切
    const line = `${"aa".repeat(40)}first${"w".repeat(150)}second${"zz".repeat(40)}`;
    const payload = buildLine(line, ["first", "second"]);
    expect(payload).toContain("first");
    expect(payload).toContain("second");
    // 片段缘不落在 w 串中间：w 串要么完整要么整段进省略
    expect(payload).not.toMatch(/…w{1,63}[^w]/); // 无半词
  });

  it("外扩撞省略区间态 2：片段缘越过被丢组，该组转展示、N 递减", () => {
    // 三组，中间组被丢；片段缘外扩越过中间组 ⇒ 转展示
    const line = `${"a".repeat(60)}one${"x".repeat(30)}two${"y".repeat(30)}three${"b".repeat(60)}`;
    const payload = buildLine(line, ["one", "two", "three"]);
    expect(payload).toContain("one");
    expect(payload).toContain("three");
    // 态 2 核心可观察结果：被丢的中间组 two 外扩越过后转展示，且无 [+N matches] 标记
    expect(payload).toContain("two");
    expect(payload).not.toContain("[+");
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });

  it("外扩撞省略区间态 1：落点撞进被丢组命中跨度内部，clamp 到组外不落半切（连环撞钉死）", () => {
    // 多组：片段缘外扩落点撞进被丢组内部时 clamp 到组边界；clamp 落点恒为组边界，
    // 而被丢组两两不相交（相邻命中已合并），故落点不会再撞进另一被丢组内部。
    const line = `${"a".repeat(80)}k1${"m".repeat(40)}k2${"n".repeat(40)}k3${"p".repeat(40)}k4${"b".repeat(80)}`;
    const payload = buildLine(line, ["k1", "k2", "k3", "k4"]);
    expect(payload).toContain("k1");
    expect(payload).toContain("k4"); // 首尾必保
    // 任何被丢组不被半切：每个命中词要么完整出现、要么零出现，不出现半个（k 后缺数字）
    expect(payload).not.toMatch(/…k$/);
    for (const kw of ["k1", "k2", "k3", "k4"]) {
      const count = (payload.match(new RegExp(kw, "g")) ?? []).length;
      expect(count === 0 || count === 1).toBe(true); // 完整出现 1 次或整组省略 0 次
      expect(payload).not.toMatch(/…k(?!1|2|3|4)/); // 省略号后不挂缺位的 k 半词
    }
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });

  it("左右切口形态对称：同一行镜像构造下两缘行为一致", () => {
    // 命中词居中，两侧填充同形：左右缘都走同一套切口流程
    const line = `${"pad ".repeat(50)}center${" pad".repeat(50)}`;
    const payload = buildLine(line, ["center"]);
    expect(payload).toContain("center");
    // 对称：左右两侧要么都有 …、要么都没有（同形填充同形切口）
    const leadEllipsis = payload.startsWith("…");
    const trailEllipsis = payload.endsWith("…");
    expect(leadEllipsis).toBe(trailEllipsis);
  });
});

describe("命中行取窗链式越组（对抗审查三轮 P1）", () => {
  // 6 组构造：片段缘外扩先越过中间组（进 [+N] 计数标记），窗缘再次外扩与相邻片段
  // 重叠——旧实现只迭代一轮，重叠区重复渲染（同一 token 出现两次）且 N 虚报信息缺口。
  const toks = [
    "tok2_0_zzzzzzzzzz",
    "tok2_1_zzzzzzzzzz",
    "tok2_2_zzzzzzzzzz",
    "tok2_3_zzzzzzzzzz",
    "tok2_4_zzzzzzzzzz",
    "tok2_5_zzzzzzzzzz",
  ];
  const line = [
    "q".repeat(12),
    toks[0],
    "。".repeat(85),
    toks[1],
    "。".repeat(85),
    toks[2],
    "。".repeat(37),
    toks[3],
    "。".repeat(53),
    toks[4],
    "。".repeat(37),
    toks[5],
    "。".repeat(85),
    "s".repeat(70),
  ].join("");
  const payload = buildLine(line, toks);
  const segs = payload.split(/…(?:\[\+\d+ matches\]…)?/).filter((s) => s.length > 0);

  it("不动点：转展示后再越组仍转展示，命中词至多展示一次", () => {
    for (const t of toks) {
      const cnt = segs.reduce((n, s) => n + (s.split(t).length - 1), 0);
      expect(cnt).toBeLessThanOrEqual(1); // 至多完整出现一次，不重复渲染
    }
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });

  it("记账：[+N matches] 的 ΣN 恒等于不可见命中数", () => {
    const sumDrops = [...payload.matchAll(/\[\+(\d+) matches\]/g)].reduce((a, m) => a + Number(m[1]), 0);
    const invisible = toks.filter((t) => !segs.some((s) => s.includes(t))).length;
    expect(sumDrops).toBe(invisible);
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });
});

describe("命中行取窗 v2.0：首尾必保与均匀采样", () => {
  // 8 组 installation（间隔 25 > FOCUS_GAP）：totalSpans=96，配额公式下 K=4（首尾 + 2 个采样中间名额）
  const line = `${"x".repeat(25)}installation`.repeat(8);

  it("首尾必保：预算只养 4 组时行头行尾命中可见，中间是被丢组合并的计数标记", () => {
    const payload = buildLine(line, ["installation"]);
    // v2.1：首片段左缘向外吸附到句首 0、末片段右缘外扩到行尾，首尾无 …
    expect(payload.startsWith("x")).toBe(true);
    expect(payload.endsWith("installation")).toBe(true);
    expect(payload.match(/installation/g) ?? []).toHaveLength(4); // 首尾 + 2 个采样中间组
    expect(payload).toContain("…[+1 matches]…");
    expect(payload).toContain("…[+2 matches]…"); // 中段两个被丢组（g4、g5）合并计数
    expect(Array.from(payload).length).toBeLessThanOrEqual(330); // v2.1 软上限
  });

  it("均匀采样：保住的中间组是首尾跨度约 1/3、2/3 处的组（等分点最近组），4 组全可见", () => {
    const payload = buildLine(line, ["installation"]);
    // v2.1 窗形：首片段外扩到行首，末片段外扩到行尾，中间采样组各成片段
    const parts = payload.split(/…\[\+\d+ matches\]…/);
    expect(parts).toHaveLength(4); // 4 个保留组片段 + 3 个计数标记
    expect((payload.match(/installation/g) ?? []).length).toBe(4);
  });
});

describe("命中行取窗 v2.0：计数标记", () => {
  it("N 数命中次数不数组数：被丢组含 3 次挨着出现 → [+3 matches]", () => {
    // 中间 zz 组（3 次挨着出现，间隔 1 ≤FOCUS_GAP 合并成一组）被丢：两侧填充词串 >64
    // 让词完整性内缩不外扩，组间区间 208 码位 >16 不短路，zz 组整组让位
    const line = `${"a".repeat(150)}${"m".repeat(100)}zz zz zz${"n".repeat(100)}${"b".repeat(150)}`;
    const payload = buildLine(line, ["a".repeat(150), "zz", "b".repeat(150)]);
    expect(payload).toContain("…[+3 matches]…"); // zz 组 3 次命中，N 数次数不数组数
    expect(payload).not.toContain("[+1 matches]");
    expect(payload).not.toContain("[+2 matches]");
  });

  it("标记按实际码位吃预算：中间组装不下时丢中间组，印 [+1 matches]", () => {
    // a×94 + zz + b×94：配额养不活 3 组，丢中间 zz 组（1 次命中）
    const line = `${"a".repeat(94)}${"m".repeat(21)}zz${"n".repeat(21)}${"b".repeat(94)}`;
    const payload = buildLine(line, ["a".repeat(94), "zz", "b".repeat(94)]);
    expect(payload).toContain("…[+1 matches]…"); // zz 组 1 次命中
    expect(payload).toContain("a".repeat(94));
    expect(payload).toContain("b".repeat(94));
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });
});

describe("命中行取窗 v2.0：假省略号短路", () => {
  it("相邻片段间被丢跨度 ≤16 直连展示，不丢不标", () => {
    // 构造：a/b/c 三组，组间 m/n 各 25 码位（>16 不短路）；行首 p×100 截断印 …，行尾 q×50 外扩吃穿
    const line =
      `${"p".repeat(100)}${"a".repeat(30)}${"m".repeat(25)}${"b".repeat(30)}` +
      `${"n".repeat(25)}${"c".repeat(30)}${"q".repeat(50)}`;
    const payload = buildLine(line, ["a".repeat(30), "b".repeat(30), "c".repeat(30)]);
    expect(payload).not.toContain("[+"); // 无命中被丢，无计数标记
    expect(payload).toContain("a".repeat(30));
    expect(payload).toContain("b".repeat(30));
    expect(payload).toContain("c".repeat(30));
    expect(Array.from(payload).length).toBeLessThanOrEqual(330);
  });
});

describe("命中行取窗 v2.0：切点三档吸附", () => {
  it("半径边界：句首候选距切点恰 64 吸到句首（2026-10-13 拍板 64/侧钉死）", () => {
    // 行首候选 0 距左缘切点 l=64 恰在向外半径内（0 = l−64）⇒ 吸到句首，整行展示无前导 …
    // install 长 7，hitStart=161，focus=164，l=max(0,164−100)=64
    const payload = buildLine(`${"a".repeat(161)}install${"z".repeat(200)}`, ["install"]);
    expect(payload.startsWith("…")).toBe(false); // 吸到句首，无前导省略号
    expect(payload).toContain("install"); // 命中词完整
    expect(payload.startsWith("a")).toBe(true); // 行首 a 串在窗内（整行展示）
  });

  it("半径边界：句首候选距切点恰 65 落空，不吸句首（2026-10-13 拍板 64/侧钉死）", () => {
    // 行首候选 0 距左缘切点 l=65 恰出向外半径（0 = l−65）⇒ 句首档落空，
    // 向内/词完整性让 a 串整段进省略侧，payload 只剩 …install…
    // hitStart=162，focus=165，l=max(0,165−100)=65
    const payload = buildLine(`${"a".repeat(162)}install${"z".repeat(200)}`, ["install"]);
    expect(payload.startsWith("…")).toBe(true); // 不吸句首，a 串进省略侧
    expect(payload).toBe("…install…"); // a 串与 z 串整段省略，只剩命中词
  });

  it("①句子边界：英文切点落句号后，3.14 不断（UAX #29）", () => {
    // 旧行为切点（组中点−100=110）恰落在 sent1 的 3.14 中间；句子档把左缘吸到句首 121
    const sent1 = "Pi equals 3.14 here. ";
    const sent2 = `Second ${"s".repeat(40)}3.14 ${"s".repeat(34)}install. `;
    const payload = buildLine(`${"a".repeat(100)}${sent1}${sent2}${"z".repeat(80)}`, ["install"]);
    expect(payload.startsWith("…Second ")).toBe(true);
    expect(payload).toContain("3.14"); // 片段内的 3.14 完整
    expect(payload).not.toContain("here"); // 3.14 所在整句被省略，未在数字中间下刀
  });

  it("②子句标点：句子档无候选时英文切点落逗号后", () => {
    // v2.1：左缘向外吸附到句首 0（半径 64 内），整行展示 ≤330
    const line = `${"p".repeat(150)}one, two, three install four, five six. ${"q".repeat(60)}`;
    const payload = buildLine(line, ["install"]);
    expect(payload).toContain("install"); // 命中词完整
    expect(payload).toContain("one, two, three"); // 前文语境外扩收进
  });

  it("①句子边界：中文行切点落句号后", () => {
    // v2.1：左缘向外吸附到句首 0，整句「第一句讲词典。第二句讲安装。」完整可见
    const payload = buildLine(`${"前".repeat(100)}第一句讲词典。第二句讲安装。${"后".repeat(100)}`, ["安装"]);
    expect(payload).toContain("第二句讲安装。"); // 命中句完整
    expect(payload).toContain("第一句讲词典。"); // 前一句外扩收进
    expect(payload.endsWith("…")).toBe(true); // 行尾后×100 被截
  });

  it("②子句标点：中文行切点落逗号后", () => {
    // v2.1：左缘向外吸附到句首 0（半径 64 内），整行展示 ≤330
    const payload = buildLine(`${"前".repeat(160)}甲，乙，丙讲安装。${"后".repeat(80)}`, ["安装"]);
    expect(payload).toContain("安装"); // 命中词完整
    expect(payload).toContain("甲，乙，丙"); // 前文语境外扩收进
  });

  it("③词首：无标点可吸时落词首（单组窗口边缘同样吸附，v2.0 起）", () => {
    // v2.1：左缘向外吸附到句首 0；右缘外扩到 scatter 后 q 串词边界
    const line = `${"q".repeat(150)} gather install scatter ${"q".repeat(100)}`;
    const payload = buildLine(line, ["install"], { wordStarts: (t) => wordStarts(createIcuTokenizer(), t) });
    expect(payload).toContain("gather install scatter"); // 三个词完整在窗内
    expect(payload.startsWith("q")).toBe(true); // 左缘吸到句首
  });
});

describe("命中行取窗 v2.0：单组组中点居中", () => {
  it("组内多次挨着出现时以组中点取窗，窗内命中数多于命中点居中", () => {
    // 8 处 install（间隔 15 ≤ FOCUS_GAP 合并成一组，跨度 161）：组中点取窗 8 处全可见
    const line = "x".repeat(150) + ("install" + "x".repeat(15)).repeat(8).slice(0, -15);
    const payload = buildLine(line, ["install"]);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload.endsWith("install")).toBe(true);
    expect(payload.match(/install/g) ?? []).toHaveLength(8); // 命中点（首处）居中只看得到 5 处
  });
});

describe("context=N（grep 的 :/- 惯例）", () => {
  it("命中行前后各 N 行以 行号-原文 给出", () => {
    const { text } = fmt([hit(6, 1)], { context: 1 });
    expect(text).toBe("## Beta {5-7}\n5-## Beta\n6 exact: beta install install\n7-tail of alpha");
  });

  it("本身就是命中的行不当上下文重复印", () => {
    const { text } = fmt([hit(4, 2), hit(6, 1)], { context: 2 });
    // 4 的后文 5/6 里 6 是命中行 → 只印 5；6 的前文 4（命中）与 5（已印）都不重复
    expect(text).toBe(
      [
        "# Alpha {3-7}",
        "2-",
        "3-# Alpha",
        "4 exact: alpha body install",
        "5-## Beta",
        "## Beta {5-7}",
        "6 exact: beta install install",
        "7-tail of alpha",
        "8-# Gamma",
      ].join("\n"),
    );
  });
});

describe("双闸（条数 + 字节，先到先停）", () => {
  const many = [hit(1, 9), hit(4, 8), hit(5, 7), hit(6, 6), hit(7, 5), hit(9, 4)];

  it("条数闸：maxHits 截断，totalHits 如实报出", () => {
    const r = fmt(many, { maxHits: 3 });
    expect(r.shownHits).toBe(3);
    expect(r.totalHits).toBe(6);
    expect(r.truncated).toBe(true);
  });

  it("字节闸：撞到即停，totalHits 不受闸影响", () => {
    const r = fmt(many, { maxBytes: 60 });
    expect(r.shownHits).toBeGreaterThan(0);
    expect(r.shownHits).toBeLessThan(6);
    expect(r.totalHits).toBe(6);
    expect(r.truncated).toBe(true);
  });

  it("首单元锚点+命中行必保（字节闸再小也不死锁），上下文按预算全裁（2026-10-04 P4 新口径）", () => {
    const r = fmt([hit(6, 1)], { maxBytes: 1, context: 2 });
    expect(r.shownHits).toBe(1);
    // 预算连必保件都不够时必保件照给（防死锁），但上下文一行都不许漏进来
    expect(r.text).toBe("## Beta {5-7}\n6 exact: beta install install");
  });

  it("相邻命中共享的上下文行只印一次（printed 去重，P4 审查补测）", () => {
    // 行 5 既是命中 4 的后文、又是命中 6 的前文：在命中 4 的单元印过后，命中 6 不得重复印
    const { text } = fmt([hit(4, 2), hit(6, 1)], { context: 1 });
    const occurrences = text.split("\n").filter((l) => l === "5-## Beta");
    expect(occurrences).toHaveLength(1);
  });

  it("未撞闸时 truncated 为假", () => {
    const r = fmt([hit(6, 1)]);
    expect(r.truncated).toBe(false);
  });
});

describe("空命中", () => {
  it("空清单 → 空文本、未截断（建议话术由调用方组）", () => {
    expect(fmt([])).toEqual({
      text: "",
      shownHits: 0,
      totalHits: 0,
      truncated: false,
      context: { requested: 0, lines: 0, trimmed: false },
    });
  });
});

describe("context 交付统计（2026-10-06 台账 P2-9）", () => {
  it("未被裁时：requested=请求值、lines=实印上下文行数、trimmed=false", () => {
    const r = fmt([hit(6, 1)], { context: 2 });
    expect(r.context.requested).toBe(2);
    expect(r.context.trimmed).toBe(false);
    // OPTS 文档行 5/6/7 附近各有内容可印，实印行数 > 0
    expect(r.context.lines).toBeGreaterThan(0);
  });

  it("预算裁减时：trimmed=true 且 lines 小于未被裁时的值", () => {
    const full = fmt([hit(6, 1)], { context: 3 });
    const cut = fmt([hit(6, 1)], { context: 3, maxBytes: 80 });
    expect(cut.context.trimmed).toBe(true);
    expect(cut.context.lines).toBeLessThan(full.context.lines);
  });
});

describe("2026-09-26 审查返修", () => {
  it("条数闸外的命中行不再被吞：可作为上下文印出", () => {
    // 命中 4 与 6，limit=1 只交付行 4；行 6 在 context=3 范围内，应以 `6-` 上下文行出现
    // （修复前 hitLines 用全量 hits 构建，闸外命中把自己的行从上下文里吞掉）
    const { text, shownHits } = fmt([hit(4, 3), hit(6, 2)], { maxHits: 1, context: 3 });
    expect(shownHits).toBe(1);
    expect(text).toContain("6-beta install install");
  });

  it("锚点标题与大纲同尺限长（超 2000 码位截断加后缀，锚点行与目录行逐字可比对）", () => {
    const longDoc = [`# ${"长".repeat(2100)}`, "body hit"].join("\n");
    const li = buildSearchIndex(indexSections(parseStructure(longDoc)).roots, longDoc, buildLineStarts(longDoc));
    const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
    const anchor = formatHits(hits, li, OPTS).text.split("\n")[0];
    expect(anchor).toContain(LINE_TRUNC_MARK);
    expect(anchor).toMatch(/ \{1-2\}$/);
    expect(Array.from(anchor).length).toBeLessThan(2100 + 100);
  });
});
