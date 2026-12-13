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
import type { CodeSpan, SearchIndex, SearchSectionDoc } from "../types.js";
import { CJK_RUN, TOKEN_RE } from "../util/text/tokenizer.js";
import { createIcuTokenizer, type WordTokenizer } from "../util/text/wordTokenizer.js";
import { takeChars } from "../util/text/codePoints.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { isWordCandidate, type WordFilterContext } from "../util/text/wordFilter.js";
import { CONFIG } from "../config.js";

export interface TagOptions {
  /** 每节最多几个 tag（裁定 4：5） */
  maxTags: number;
  /** 单个 tag 的码位上限（裁定 4：20），超出直接截断 */
  maxChars: number;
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

/** `sectionTags` 的代码词与短强调选项（合并成单一选项对象，保持签名简洁） */
export interface CodeWordOptions {
  /** 本节每个词的出现分布（`codeWordCounts` 的产物）；缺省 = 本道不过滤（老调用点两态不变） */
  counts?: ReadonlyMap<string, { total: number; inCode: number }>;
  /** 代码词取舍：true = 剔除（默认）；false = 降权（排在非代码词之后）。显式标 boolean：CONFIG 是 as const */
  drop?: boolean;
  /** 本节短 `strong` 区间内出现的词元集合（2026-12-13）；缺省 = 不加权 */
  strongWords?: ReadonlySet<string>;
  /** 本节落在链接/图片目标 URL 区间内的词元出现次数（2026-12-13）；缺省 = 不扣除 */
  urlCounts?: ReadonlyMap<string, number>;
}

/** 遍历本节指定行内区间中出现的全部词元（供 `strongSpans` 与 `urlSpans` 共用，免重复扫描逻辑） */
function forEachRegionWord(
  doc: SearchSectionDoc,
  regions: CodeRegions | undefined,
  scanLine: (line: number) => Array<{ word: string; start: number }>,
  onWord: (word: string) => void,
): void {
  if (regions === undefined) return;
  for (const n of doc.lines) {
    const lineRegions = regions.byLine.get(n);
    if (lineRegions === undefined || lineRegions.length === 0) continue;
    for (const { word, start } of scanLine(n)) {
      if (inCode(lineRegions, start, word.length)) onWord(word);
    }
  }
}

/** 收集本节短 `strong` 区间内的词元集合（与 `codeWordCounts` 同一词元定位口径） */
function collectStrongWords(
  doc: SearchSectionDoc,
  regions: CodeRegions | undefined,
  lineOf: (line: number) => string,
  tokenizer: WordTokenizer,
): Set<string> | undefined {
  const out = new Set<string>();
  forEachRegionWord(
    doc,
    regions,
    (n) => wordPositions(tokenizer, lineOf(n)),
    (word) => out.add(word),
  );
  return out.size > 0 ? out : undefined;
}

/** 统计本节落在链接/图片目标 URL 区间内的词元出现次数 */
function collectUrlCounts(
  doc: SearchSectionDoc,
  regions: CodeRegions | undefined,
  lineOf: (line: number) => string,
  tokenizer: WordTokenizer,
): Map<string, number> | undefined {
  const out = new Map<string, number>();
  forEachRegionWord(
    doc,
    regions,
    (n) => wordPositions(tokenizer, lineOf(n)),
    (word) => out.set(word, (out.get(word) ?? 0) + 1),
  );
  return out.size > 0 ? out : undefined;
}

interface ScoredTag {
  term: string;
  tf: number;
  df: number;
  codeWord: boolean;
  strong: boolean;
  score: number;
}

function compareScoredTags(a: ScoredTag, b: ScoredTag): number {
  return (
    Number(a.codeWord) - Number(b.codeWord) ||
    b.score - a.score ||
    b.tf - a.tf ||
    a.df - b.df ||
    (a.term < b.term ? -1 : a.term > b.term ? 1 : 0)
  );
}

function scoreTagCandidates(
  doc: SearchSectionDoc,
  wordDocFreq: ReadonlyMap<string, number>,
  docCount: number,
  exclude: ReadonlySet<string> | undefined,
  codeWords: CodeWordOptions,
): { candidates: ScoredTag[]; totalOcc: number } {
  const candidates: ScoredTag[] = [];
  const ctx: WordFilterContext = { wordDocFreq, docCount };
  const dropCodeWords = codeWords.drop ?? CONFIG.searchTagCodeWordsDrop;
  const strongWords = codeWords.strongWords;
  const urlCounts = codeWords.urlCounts;
  let totalOcc = 0;

  for (const [term, rawTf] of doc.wordTf) {
    const tf = rawTf - (urlCounts?.get(term) ?? 0);
    if (tf <= 0 || exclude?.has(term) || !isWordCandidate(term, ctx)) continue; // ⓪ 先扣 URL 与标题回声，后滤
    const counts = codeWords.counts?.get(term);
    const codeWord = counts !== undefined && isCodeWord(counts);
    if (codeWord && dropCodeWords) continue;
    totalOcc += tf;
    const df = wordDocFreq.get(term) ?? 1;
    const mildIdf = docCount >= 4 ? 1 + CONFIG.searchTagIdfWeight * Math.log((docCount + 1) / (df + 1)) : 1;
    const strong = strongWords?.has(term) === true;
    const score = tf * mildIdf * (strong ? CONFIG.searchTagStrongBoost : 1);
    candidates.push({ term, tf, df, codeWord, strong, score });
  }
  return { candidates, totalOcc };
}

function selectDynamicTags(candidates: ScoredTag[], totalOcc: number, opts: TagOptions): string[] {
  if (candidates.length === 0) return [];
  candidates.sort(compareScoredTags);
  const floor = candidates[0].score * CONFIG.searchTagMinPRatio;
  // 仅当本节存在 tf>=2 或短强调锚点词时才剔除普通 tf=1 凑数词；全节均为 tf=1 的清单节不剃空
  const hasAnchor = candidates.some((c) => !c.codeWord && (c.tf >= 2 || c.strong));
  const dropPlainTf1 = totalOcc >= CONFIG.searchTagTf1MinSectionWords && hasAnchor;
  const out: string[] = [];
  for (const item of candidates) {
    if (out.length >= opts.maxTags) break;
    // 降权档的代码词（codeWord=true）整体排在非代码词后，非代码词走 min_p 动态截断
    if (!item.codeWord && item.score < floor) continue;
    if (dropPlainTf1 && item.tf === 1 && !item.strong) continue;
    out.push(takeChars(item.term, opts.maxChars));
  }
  return out;
}

/**
 * 本节 tags（DESIGN 20261009 裁定 T1/T6 + 20261122 §四 + 2026-12-13 温和 TF-IDF + 短强调加权 + min_p 截断）。
 * 候选先扣后滤：⓪ 标题回声 → 五道词级过滤链 → 代码块词降权/剔除 →
 * 得分 = `tf × (1 + idfWeight·ln((N+1)/(df+1))) × strongBoost`，
 * 再按 `min_p`（相对首名得分比例）与非超短节 `tf=1` 门槛动态截断（上限 `opts.maxTags`）。
 */
export function sectionTags(
  doc: SearchSectionDoc,
  wordDocFreq: ReadonlyMap<string, number>,
  docCount: number,
  opts: TagOptions,
  /** 标题回声扣除（裁定 T6）：本节标题词元集合；缺省 = 不扣（PREAMBLE/chunk 桶） */
  exclude?: ReadonlySet<string>,
  /** 代码块词与短强调选项；缺省 = 不做代码词过滤与强调加权 */
  codeWords: CodeWordOptions = {},
): string[] {
  const { candidates, totalOcc } = scoreTagCandidates(doc, wordDocFreq, docCount, exclude, codeWords);
  return selectDynamicTags(candidates, totalOcc, opts);
}

/**
 * 全文各节的 tags（键 = section_id 或 PREAMBLE_DOC_ID；空候选给空数组，调用方渲染时不印）。
 * 标题回声扣除只对可锚定节（真标题节）生效——anchorable 不含 PREAMBLE 与 chunk 桶，天然跳过。
 * 标题经与正文同一策略切词（裁定 T6），井号等非词字符不产出词元。
 * 2026-11-22 / 2026-12-13：分别按 `index.codeSpans` 与 `index.strongSpans` 切出本节区间。
 */
export function buildAllTags(
  index: SearchIndex,
  opts: TagOptions,
  tokenizer: WordTokenizer = createIcuTokenizer(),
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const dropCodeWords = CONFIG.searchTagCodeWordsDrop;
  const lineOf = (n: number): string => sliceLines(index.source, index.lineStarts, n, n);
  for (const doc of index.docs) {
    const node = index.anchorable.get(doc.id);
    const exclude = node ? new Set(tokenizer.words(node.title)) : undefined;
    const codeRegions = sectionSpanRegions(index, doc, index.codeSpans);
    const counts = codeWordCounts(doc, codeRegions, lineOf, tokenizer);
    const strongRegions = sectionSpanRegions(index, doc, index.strongSpans ?? []);
    const strongWords = collectStrongWords(doc, strongRegions, lineOf, tokenizer);
    const urlRegions = sectionSpanRegions(index, doc, index.urlSpans ?? []);
    const urlCounts = collectUrlCounts(doc, urlRegions, lineOf, tokenizer);
    out.set(
      doc.id,
      sectionTags(doc, index.wordDocFreq, index.docs.length, opts, exclude, {
        counts,
        drop: dropCodeWords,
        strongWords,
        urlCounts,
      }),
    );
  }
  return out;
}

/**
 * 本节范围内每一行的偏移区间（相对行首，码元）：把全文的 `spans` 按行起点换算到行内。
 * 供 `codeSpans` 与 `strongSpans` 共用，避免两份重复逻辑。
 */
function sectionSpanRegions(
  index: SearchIndex,
  doc: SearchSectionDoc,
  spans: readonly CodeSpan[],
): CodeRegions | undefined {
  if (spans.length === 0) return undefined;
  const byLine = new Map<number, Array<readonly [number, number]>>();
  for (const n of doc.lines) {
    const lineStart = index.lineStarts[n - 1];
    if (lineStart === undefined) continue;
    const lineEnd = index.lineStarts[n] ?? index.source.length;
    const pieces = spans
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
