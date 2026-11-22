/**
 * 大纲条目 tags（DESIGN 20261009 tags切词策略可插拔，裁定 T1/T5/T6）：每节 top 5 个词，
 * 每个最长 20 码位、按词频降序，渲染在大纲行尾注后（`[npm, install, 配置]`）。
 * 数据源是按词切的 wordTf（裁定 T1）——tags 以词形展示给读者，碎片与假词直接误导，
 * bigram 滑窗不辨词边界（「层解」「么睡」「走神」皆病例），search 的 bigram 检索不受影响。
 *
 * 候选先扣后滤（裁定 T6 次序：先扣标题回声，后跑过滤）：
 * ⓪本节标题词全额扣除（tags 只含正文里超出标题的信息；PREAMBLE/chunk 桶无标题跳过）；
 * ①英文停用词小表——不过滤的话英文文档的 tags 恒为 the/and/of，毫无信息量；
 * ②df 比率 > 0.5 的词（遍布各节的词没有区分度；读 wordTf 词表自己的 wordDocFreq），
 *   桶太少（<4）时比率失真，这道停用；
 * ③码位长度 < 2 的词——ICU 对词典未收录词拆出的单字（「铁律」→铁/律）信息量不足；
 * ④纯数字串——"10"/"11"这类编号词对小节没有表意能力；
 * ⑤CJK 双字虚词黑名单（整词级，裁定 T5）——词典整词含功能字是正当词（「会议」「可见」），
 *   不做按字过滤；只拦「为什么」「这些」这类整词即虚词的词。取值依据记 IMPL。
 * 同频决胜：先按 df 降序（在全文档更多节出现的词更有代表性），再按码元字典序（确定性）。
 */
import type { SearchIndex, SearchSectionDoc } from "./searchIndex.js";
import { CJK_RUN, TOKEN_RE } from "./tokenizer.js";
import { createIcuTokenizer, type WordTokenizer } from "./wordTokenizer.js";
import { takeChars } from "./text.js";
import { sliceLines } from "../pipeline/sectionIndexer.js";
import { CONFIG } from "../config.js";

export interface TagOptions {
  /** 每节最多几个 tag（裁定 4：5） */
  maxTags: number;
  /** 单个 tag 的码位上限（裁定 4：20），超出直接截断 */
  maxChars: number;
}

/** 英文停用词小表：只收"当 tag 一定没有信息量"的闭类词，不收可争议的内容词 */
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "not",
  "no",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "may",
  "might",
  "if",
  "when",
  "where",
  "which",
  "who",
  "what",
  "how",
  "than",
  "then",
  "so",
  "we",
  "you",
  "he",
  "she",
  "they",
  "them",
  "his",
  "her",
  "their",
  "our",
  "your",
  "my",
  "me",
  "him",
  "us",
]);

/** df 比率停用词阈值（与结构评分器 STOPWORD_DF_RATIO 同值同思路） */
const STOP_DF_RATIO = 0.5;

/**
 * CJK 双字虚词黑名单（裁定 T5，整词级）：词级切分后 bigram 功能字问题消失，
 * 换拦「整词本身就是虚词」的词——代词/助词/连接词/疑问词。不收数词与能愿类
 * （「三层」「可见」是正当标签）。取值依据见 IMPL。
 */
const CJK_FUNCTION_WORDS = new Set([
  "为什么",
  "什么",
  "怎么",
  "这样",
  "那样",
  "这么",
  "那么",
  "这些",
  "那些",
  "这个",
  "那个",
  "如果",
  "但是",
  "可是",
  "不过",
  "然后",
  "还是",
  "因为",
  "所以",
  "我们",
  "你们",
  "他们",
  "她们",
  "它们",
  "自己",
  "大家",
  "可以",
  "应该",
  "没有",
  "不是",
  "就是",
  "也是",
  "都是",
  "还有",
  "以及",
  "或者",
  "并且",
  "而且",
  "的话",
  "有些",
  "一些",
  "一样",
  "一直",
  "一点",
]);

/** 词级候选过滤上下文（df 比率过滤 ② 需要；缺省 = 不做 df 过滤，供单段落本地词频复用） */
export interface WordFilterContext {
  /** 词 → 出现在几个桶（SearchIndex.wordDocFreq）；缺省 = 不跑 df 比率过滤 */
  wordDocFreq?: ReadonlyMap<string, number>;
  /** 桶总数（SearchIndex.docs.length）；与 wordDocFreq 同时给才跑 df 比率过滤 */
  docCount?: number;
}

/**
 * 代码区间归属（2026-11-22 DESIGN 高重复标题文档适配 §四）：本节每一行**落在代码里的码元区间**。
 * 只给"某词在本节的出现是否落在代码里"这一个判据用，不参与渲染。
 *
 * 为什么按行给而不是按整节给：`SearchSectionDoc.lines` 是行号表，取词也是逐行取的
 * （`sliceLines`），按行带着区间就不必再猜偏移；行内区间用**该行在全文的起始偏移**换算，
 * 与 `ParsedDoc.codeSpans` 同一坐标系（UTF-16 码元，左闭右开）。
 */
export interface CodeRegions {
  /** 行号 → 该行内属于代码的 [起, 止) 区间（相对行首，码元）；无代码的行不必出现 */
  byLine: ReadonlyMap<number, ReadonlyArray<readonly [number, number]>>;
}

/** 形态类过滤：码位长度 <2 与纯数字串（对 tag/clue 均无表意能力） */
function failsShapeFilter(term: string): boolean {
  if (Array.from(term).length < 2) return true;
  return /^\d+$/.test(term);
}

/** 词汇类过滤：英文停用词小表与 CJK 整词虚词黑名单 */
function failsLexicalFilter(term: string): boolean {
  return STOPWORDS.has(term) || CJK_FUNCTION_WORDS.has(term);
}

/** df 比率过滤：遍布各节的词没有区分度；桶太少（<4）时比率失真，这道停用（缺 df 材料时跳过） */
function failsDfFilter(term: string, ctx: WordFilterContext): boolean {
  const { wordDocFreq, docCount } = ctx;
  return (
    wordDocFreq !== undefined &&
    docCount !== undefined &&
    docCount >= 4 &&
    (wordDocFreq.get(term) ?? 0) / docCount > STOP_DF_RATIO
  );
}

/**
 * 词级候选五道过滤链（裁定 T5/T6，title echo 扣除 ⓪ 由调用方先做）：
 * ①英文停用词 ②df 比率 >0.5（桶太少 <4 时失真，跳过）③码位长度 <2 ④纯数字串 ⑤CJK 整词虚词黑名单。
 * 抽成单一来源：大纲 tags 与 paragraph_map 的「词频 top 词」线索共用同一套口径，不各写一份。
 */
export function isWordCandidate(term: string, ctx: WordFilterContext = {}): boolean {
  return !failsShapeFilter(term) && !failsLexicalFilter(term) && !failsDfFilter(term, ctx);
}

/**
 * 一行里每个词元的出现位置（码元下标，按出现顺序、允许重复）：与 `wordTokenizer` 的切词
 * 逐字同源——英文/数字按 `TOKEN_RE` 整 run 一个词，CJK run 交策略切词后按 `indexOf` 前移定位。
 * 抽成本地函数而不是复用 `wordStarts`：那个返回 Set，重复词只留一次，算不出"出现次数"。
 */
function wordPositions(tokenizer: WordTokenizer, text: string): Array<{ word: string; start: number }> {
  const out: Array<{ word: string; start: number }> = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    const base = match.index ?? 0;
    if (!CJK_RUN.test(run)) {
      out.push({ word: run, start: base });
      continue;
    }
    let cursor = 0;
    for (const word of tokenizer.words(run)) {
      const at = run.indexOf(word, cursor);
      if (at < 0) break;
      out.push({ word, start: base + at });
      cursor = at + word.length;
    }
  }
  return out;
}

/** 位置是否整段落在某个代码区间内（区间已合并、按起点升序） */
function inCode(regions: ReadonlyArray<readonly [number, number]>, at: number, len: number): boolean {
  for (const [start, end] of regions) {
    if (at >= start && at + len <= end) return true;
  }
  return false;
}

/**
 * 代码块词判据（DESIGN 20261122 §四，2026-11-22）：**通用机制，不认任何具体词**。
 *
 * 对每个候选词统计它在**本节正文**的出现次数，以及其中落在**代码块（围栏 / 缩进）与行内代码**
 * 里的次数；「代码内占比 ≥ `CONFIG.searchTagCodeRatioThreshold`」即视为代码词。
 * `path` / `type` / `description` 这类 JSON 键名因此被自动识别——不需要认识它们；
 * 换成 Python 日志的 `args`/`kwargs`、SQL 的 `select`/`from` 同样生效。
 *
 * 这道**追加在五道过滤链之后**（裁定 T6「先扣后滤」的次序不变）：先扣标题回声、再跑五道，
 * 最后按代码占比处置。占比为 0（或本节无代码区间）的词一律不受影响——正常正文词不动。
 */
export function isCodeWord(counts: { total: number; inCode: number }): boolean {
  if (counts.total <= 0 || counts.inCode <= 0) return false;
  return counts.inCode / counts.total >= CONFIG.searchTagCodeRatioThreshold;
}

/**
 * 本节每个词的出现分布：总次数与落在代码里的次数（键与 `doc.wordTf` 同源同口径）。
 * 逐行单趟扫描（O(本节正文)，与词表大小无关），行内代码区间来自建索引期切好的 `CodeRegions`。
 * `regions` 缺省 = 整道跳过并返回空表：老调用点与单测因此不受影响。
 */
export function codeWordCounts(
  doc: SearchSectionDoc,
  regions: CodeRegions | undefined,
  lineOf: (line: number) => string,
  tokenizer: WordTokenizer,
): Map<string, { total: number; inCode: number }> {
  const out = new Map<string, { total: number; inCode: number }>();
  if (regions === undefined) return out;
  for (const n of doc.lines) {
    const text = lineOf(n);
    const lineRegions = regions.byLine.get(n);
    for (const { word, start } of wordPositions(tokenizer, text)) {
      const acc = out.get(word) ?? { total: 0, inCode: 0 };
      acc.total += 1;
      if (lineRegions !== undefined && lineRegions.length > 0 && inCode(lineRegions, start, word.length))
        acc.inCode += 1;
      out.set(word, acc);
    }
  }
  return out;
}

/** `sectionTags` 的代码词选项（2026-11-22 §四）：合并成一个对象，免得参数表继续变长 */
export interface CodeWordOptions {
  /** 本节每个词的出现分布（`codeWordCounts` 的产物）；缺省 = 本道不过滤（老调用点两态不变） */
  counts?: ReadonlyMap<string, { total: number; inCode: number }>;
  /** 代码词取舍：true = 剔除（默认）；false = 降权（排在非代码词之后）。显式标 boolean：CONFIG 是 as const */
  drop?: boolean;
}

/**
 * 本节 tags（DESIGN 20261009 裁定 T1/T6 + 20261122 §四）。
 * 候选先扣后滤：⓪ 标题回声 → 五道词级过滤链 → **代码块词降权/剔除（最后一道）**。
 */
export function sectionTags(
  doc: SearchSectionDoc,
  wordDocFreq: ReadonlyMap<string, number>,
  docCount: number,
  opts: TagOptions,
  /** 标题回声扣除（裁定 T6）：本节标题词元集合；缺省 = 不扣（PREAMBLE/chunk 桶） */
  exclude?: ReadonlySet<string>,
  /** 代码块词那一道的选项；缺省 = 本道不过滤 */
  codeWords: CodeWordOptions = {},
): string[] {
  const candidates: Array<[string, number, boolean]> = [];
  const ctx: WordFilterContext = { wordDocFreq, docCount };
  const dropCodeWords = codeWords.drop ?? CONFIG.searchTagCodeWordsDrop;
  for (const [term, count] of doc.wordTf) {
    if (exclude?.has(term)) continue; // ⓪ 先扣后滤
    if (!isWordCandidate(term, ctx)) continue;
    // 本道追加在五道之后（裁定 T6 的次序语义不变）：不认词表，只看"这个词主要出现在代码里吗"
    const counts = codeWords.counts?.get(term);
    const codeWord = counts !== undefined && isCodeWord(counts);
    if (codeWord && dropCodeWords) continue;
    candidates.push([term, count, codeWord]);
  }
  // **非代码词优先**（只降权那档生效：代码词整体后移，词频再高也压不过正文词）
  // → 词频降序 → 同频按 df 降序（更有全文档代表性的靠前）→ 码元字典序（跨环境确定性，不用 localeCompare）
  candidates.sort(
    (a, b) =>
      Number(a[2]) - Number(b[2]) ||
      b[1] - a[1] ||
      (wordDocFreq.get(b[0]) ?? 0) - (wordDocFreq.get(a[0]) ?? 0) ||
      (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  return candidates.slice(0, opts.maxTags).map(([term]) => takeChars(term, opts.maxChars));
}

/**
 * 全文各节的 tags（键 = section_id 或 PREAMBLE_DOC_ID；空候选给空数组，调用方渲染时不印）。
 * 标题回声扣除只对可锚定节（真标题节）生效——anchorable 不含 PREAMBLE 与 chunk 桶，天然跳过。
 * 标题经与正文同一策略切词（裁定 T6），井号等非词字符不产出词元。
 * 2026-11-22：每节先按 `index.codeSpans` 切出**本节范围内的代码区间**，再交给代码块词那一道。
 */
export function buildAllTags(
  index: SearchIndex,
  opts: TagOptions,
  tokenizer: WordTokenizer = createIcuTokenizer(),
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const dropCodeWords = CONFIG.searchTagCodeWordsDrop;
  for (const doc of index.docs) {
    const node = index.anchorable.get(doc.id);
    const exclude = node ? new Set(tokenizer.words(node.title)) : undefined;
    // 本节正文的代码区间：只切本节拥有的行（`doc.lines` 已按行给好），不重扫全文
    const regions = sectionCodeRegions(index, doc);
    const counts = codeWordCounts(doc, regions, (n) => sliceLines(index.source, index.lineStarts, n, n), tokenizer);
    out.set(
      doc.id,
      sectionTags(doc, index.wordDocFreq, index.docs.length, opts, exclude, { counts, drop: dropCodeWords }),
    );
  }
  return out;
}

/**
 * 本节范围内每一行的代码区间（相对行首，码元）：把全文的 `codeSpans` 按行起点换算到行内。
 * 行起点由 `lineStarts` 直接给出（O(1)），不重扫原文。区间已排序合并，故每行只需一趟扫描。
 */
function sectionCodeRegions(index: SearchIndex, doc: SearchSectionDoc): CodeRegions | undefined {
  if (index.codeSpans.length === 0) return undefined;
  const byLine = new Map<number, Array<readonly [number, number]>>();
  for (const n of doc.lines) {
    const lineStart = index.lineStarts[n - 1];
    if (lineStart === undefined) continue;
    const lineEnd = index.lineStarts[n] ?? index.source.length;
    const pieces = index.codeSpans
      .filter((span) => span.end > lineStart && span.start < lineEnd)
      .map((span): readonly [number, number] => [
        Math.max(span.start, lineStart) - lineStart,
        Math.min(span.end, lineEnd) - lineStart,
      ])
      .filter(([from, to]) => to > from);
    if (pieces.length > 0) byLine.set(n, pieces);
  }
  return byLine.size > 0 ? { byLine } : undefined;
}
