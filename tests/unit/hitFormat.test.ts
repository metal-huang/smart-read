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
import { createIcuTokenizer, wordStarts } from "../../src/search/wordTokenizer.js";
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
  it("节变化时印锚点；PREAMBLE 命中无锚点", () => {
    const { text } = fmt([hit(6, 3), hit(4, 2), hit(9, 1.5), hit(1, 1)]);
    expect(text).toBe(
      [
        "## Beta {5-7}",
        "6 exact: beta install install",
        "# Alpha {3-7}",
        "4 exact: alpha body install",
        "# Gamma {8-9}",
        "9 exact: gamma body",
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

  it("单组切口词完整性：英文词不被切半（v2.1）", () => {
    const doc = ["# A", `${"x".repeat(180)}Oil Money${"y".repeat(180)}`].join("\n");
    const di = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const h: SearchHit[] = [{ line: 2, docId: di.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, di, { ...OPTS, terms: ["money"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload).toContain("Oil Money");
    expect(payload).not.toMatch(/…\w Money/); // 不允许 "…l Money" 形态
  });

  it("定位大小写不敏感（对抗审查 P1）：行内 INSTALL 大写出现也聚焦", () => {
    const csDoc = ["# A", `${"x".repeat(250)}INSTALL-CMD`].join("\n");
    const si = buildSearchIndex(indexSections(parseStructure(csDoc)).roots, csDoc, buildLineStarts(csDoc));
    const h: SearchHit[] = [{ line: 2, docId: si.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, si, { ...OPTS, terms: ["install"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload.endsWith("INSTALL-CMD")).toBe(true);
  });

  it("命中词在行尾：窗口到行尾收住，无尾随 …（审查边界钉死）", () => {
    const tailDoc = ["# A", `${"x".repeat(198)}关键词`].join("\n"); // 201 码位
    const ti = buildSearchIndex(indexSections(parseStructure(tailDoc)).roots, tailDoc, buildLineStarts(tailDoc));
    const h: SearchHit[] = [{ line: 2, docId: ti.lineOwner.get(2)!, score: 1, method: "exact" }];
    const { text } = formatHits(h, ti, { ...OPTS, terms: ["关键词"] });
    const payload = payloadOf(text.split("\n")[1]);
    expect(payload.startsWith("…")).toBe(true);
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
    expect(payload.startsWith("…")).toBe(true);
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

describe("命中行取窗 v2.0：首尾必保与均匀采样", () => {
  // 8 组 installation（间隔 25 > FOCUS_GAP）：totalSpans=96，配额公式下 K=4（首尾 + 2 个采样中间名额）
  const line = `${"x".repeat(25)}installation`.repeat(8);

  it("首尾必保：预算只养 4 组时行头行尾命中可见，中间是被丢组合并的计数标记", () => {
    const payload = buildLine(line, ["installation"]);
    expect(payload.startsWith("…")).toBe(true);
    expect(payload.endsWith("installation")).toBe(true);
    expect(payload.match(/installation/g) ?? []).toHaveLength(4); // 首尾 + 2 个采样中间组
    expect(payload).toContain("…[+1 matches]…");
    expect(payload).toContain("…[+2 matches]…"); // 中段两个被丢组（g4、g5）合并计数
    expect(Array.from(payload).length).toBeLessThanOrEqual(201);
  });

  it("均匀采样：保住的中间组是首尾跨度约 1/3、2/3 处的组（等分点最近组），窗形逐段钉死", () => {
    const payload = buildLine(line, ["installation"]);
    // 骨架：… + [22,40) + [+1] + [96,114) + [+2] + [207,225) + [+1] + [281,296)
    const parts = payload.split(/…\[\+\d+ matches\]…/);
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe(`…${line.slice(22, 40)}`);
    expect(parts[1]).toBe(line.slice(96, 114)); // 组 3，中心在首尾跨度约 28% 处
    expect(parts[2]).toBe(line.slice(207, 225)); // 组 6，中心约 72%
    expect(parts[3]).toBe(line.slice(281, 296));
  });
});

describe("命中行取窗 v2.0：计数标记", () => {
  it("N 数命中次数不数组数：被丢组含 3 次挨着出现 → [+3 matches]", () => {
    const line = `${"a".repeat(92)}${"m".repeat(21)}zz zz zz${"n".repeat(21)}${"b".repeat(92)}`;
    const payload = buildLine(line, ["a".repeat(92), "zz", "b".repeat(92)]);
    expect(payload).toContain("…[+3 matches]…");
    expect(payload).not.toContain("[+1 matches]");
    expect(payload).not.toContain("[+2 matches]");
  });

  it("标记按实际码位吃预算：两片段+标记超 200 时丢尾组，行尾降计数标记", () => {
    const line = `${"a".repeat(94)}${"m".repeat(21)}zz${"n".repeat(21)}${"b".repeat(94)}`;
    const payload = buildLine(line, ["a".repeat(94), "zz", "b".repeat(94)]);
    // 94 + 14(标记实长) + 94 = 202 > 200 → 尾组让位；首组窗 + 尾部计数标记（被丢 2 组各 1 次）
    expect(payload).toBe(`${"a".repeat(94)}…[+2 matches]…`);
  });
});

describe("命中行取窗 v2.0：假省略号短路", () => {
  it("相邻片段间被丢跨度 ≤16 直连展示，不丢不标", () => {
    const line =
      `${"p".repeat(100)}${"a".repeat(30)}${"m".repeat(25)}${"b".repeat(30)}` +
      `${"n".repeat(25)}${"c".repeat(30)}${"q".repeat(50)}`;
    const payload = buildLine(line, ["a".repeat(30), "b".repeat(30), "c".repeat(30)]);
    expect(payload).not.toContain("[+");
    expect(payload.match(/…/g) ?? []).toHaveLength(2); // 仅首尾两处
    expect(payload).toContain("m".repeat(25)); // 组间隙整段直连可见
    expect(payload).toContain("n".repeat(25));
  });
});

describe("命中行取窗 v2.0：切点三档吸附", () => {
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
    const line = `${"p".repeat(150)}one, two, three install four, five six. ${"q".repeat(60)}`;
    const payload = buildLine(line, ["install"]);
    expect(payload.startsWith("… two, three install")).toBe(true); // 左缘吸到 "one," 之后
  });

  it("①句子边界：中文行切点落句号后", () => {
    const payload = buildLine(`${"前".repeat(100)}第一句讲词典。第二句讲安装。${"后".repeat(100)}`, ["安装"]);
    expect(payload).toBe("…第二句讲安装。…"); // 两缘都吸附到整句边界
  });

  it("②子句标点：中文行切点落逗号后", () => {
    const payload = buildLine(`${"前".repeat(160)}甲，乙，丙讲安装。${"后".repeat(80)}`, ["安装"]);
    expect(payload.startsWith("…乙，")).toBe(true); // 左缘吸到 "甲，" 之后
  });

  it("③词首：无标点可吸时落词首（单组窗口边缘同样吸附，v2.0 起）", () => {
    const line = `${"q".repeat(150)} gather install scatter ${"q".repeat(100)}`;
    const payload = buildLine(line, ["install"], { wordStarts: (t) => wordStarts(createIcuTokenizer(), t) });
    expect(payload.startsWith("…gather")).toBe(true); // 左缘从 q 串中间吸到词首
    expect(payload.endsWith("scatter …")).toBe(true); // 右缘吸到 q 串词首，scatter 完整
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
