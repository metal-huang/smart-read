/**
 * 大纲条目 tags：每节最多 top 5 个补充线索词（每个最长 20 码位），渲染在大纲行尾注后 `[a, b]`。
 * 数据源为按词切的 `wordTf`（避免 bigram 滑窗拆出无意义碎片）。
 *
 * 筛选流水线（先扣后滤）：
 * 0. 扣除 URL 目标区间出现次数与本节标题词回声（PREAMBLE/chunk 桶跳过标题扣除）；
 * 1. 五道词级过滤链（英文停用词、df 比率过滤、码位长度 ≥2、排除纯数字、CJK 整词虚词过滤）；
 * 2. 代码块词按代码内出现占比过滤或降权；
 * 3. 按 `tf × mildIdf × strongBoost` 排序并应用 min_p 与非超短节 tf=1 动态截断。
 */
import type { CodeSpan, SearchIndex, SearchSectionDoc } from "../types.js";
import { CJK_RUN, TOKEN_RE } from "../util/text/tokenizer.js";
import { createIcuTokenizer, type WordTokenizer } from "../util/text/wordTokenizer.js";
import { takeChars } from "../util/text/codePoints.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { isWordCandidate, type WordFilterContext } from "../util/text/wordFilter.js";
import { CONFIG } from "../config.js";
import { ensureWordTerms } from "./searchIndex.js";

export interface TagOptions {
  /** 每节最多输出的 tag 数 */
  maxTags: number;
  /** 单个 tag 的码位上限，超出直接截断 */
  maxChars: number;
}

/**
 * 行内区间归属：每行落在特定语法区间（代码 / 短强调 / URL）的相对行首 UTF-16 码元区间 `[start, end)`。
 */
export interface CodeRegions {
  /** 行号 → 该行内区间的 [起, 止) 列表（相对行首，码元）；无区间的行可省略 */
  byLine: ReadonlyMap<number, ReadonlyArray<readonly [number, number]>>;
}

/**
 * 提取一行里每个词元的出现位置（码元下标，按出现顺序、允许重复），与 `wordTokenizer` 切词同源。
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

/** 位置是否整段落在某个区间内（区间已按起点升序） */
function inCode(regions: ReadonlyArray<readonly [number, number]>, at: number, len: number): boolean {
  for (const [start, end] of regions) {
    if (at >= start && at + len <= end) return true;
  }
  return false;
}

/**
 * 代码块词判据：统计候选词落入代码块（围栏/缩进）与行内代码的占比，
 * 达到 `CONFIG.searchTagCodeRatioThreshold` 即视为代码词（通用机制，不依赖语言关键字表）。
 */
export function isCodeWord(counts: { total: number; inCode: number }): boolean {
  if (counts.total <= 0 || counts.inCode <= 0) return false;
  return counts.inCode / counts.total >= CONFIG.searchTagCodeRatioThreshold;
}

/**
 * 统计本节每个词的总出现次数与落在代码区间内的次数（逐行单趟扫描）。
 * `regions` 缺省时直接返回空表。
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

/** `sectionTags` 的代码词、短强调与 URL 扣除选项 */
export interface CodeWordOptions {
  /** 本节每个词的代码区间分布（`codeWordCounts` 产物）；缺省则不做代码词过滤 */
  counts?: ReadonlyMap<string, { total: number; inCode: number }>;
  /** 代码词取舍：true = 剔除（默认）；false = 降权排在非代码词之后 */
  drop?: boolean;
  /** 本节短 `strong` 区间内出现的词元集合；缺省不加权 */
  strongWords?: ReadonlySet<string>;
  /** 本节落在链接/图片目标 URL 区间内的词元出现次数；缺省不扣除 */
  urlCounts?: ReadonlyMap<string, number>;
}

/** 遍历本节指定行内区间中出现的全部词元（供 `strongSpans` 与 `urlSpans` 共用） */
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

/** 收集本节短 `strong` 区间内的词元集合 */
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
    if (tf <= 0 || exclude?.has(term) || !isWordCandidate(term, ctx)) continue; // 先扣 URL 与标题回声，后滤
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
 * 计算单节 tags：先扣 URL 与标题回声、过五道词级过滤链与代码词过滤，
 * 按 `tf × (1 + idfWeight·ln((N+1)/(df+1))) × strongBoost` 打分后做 min_p 与 tf=1 动态截断。
 */
export function sectionTags(
  doc: SearchSectionDoc,
  wordDocFreq: ReadonlyMap<string, number>,
  docCount: number,
  opts: TagOptions,
  /** 本节标题词元集合，用于扣除标题回声；PREAMBLE/chunk 桶缺省 */
  exclude?: ReadonlySet<string>,
  /** 代码块词、短强调与 URL 选项；缺省不做对应处理 */
  codeWords: CodeWordOptions = {},
): string[] {
  const { candidates, totalOcc } = scoreTagCandidates(doc, wordDocFreq, docCount, exclude, codeWords);
  return selectDynamicTags(candidates, totalOcc, opts);
}

/**
 * 计算全文各节的 tags（键 = section_id 或 PREAMBLE_DOC_ID；空候选给空数组）。
 * 标题回声扣除只对真标题节（anchorable）生效，并使用与正文相同的切词策略。
 */
export function buildAllTags(
  index: SearchIndex,
  opts: TagOptions,
  tokenizer: WordTokenizer = createIcuTokenizer(),
): Map<string, string[]> {
  ensureWordTerms(index, tokenizer);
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
 * 将全文偏移区间换算为本节各行相对行首的 UTF-16 码元区间。
 * 供 `codeSpans`、`strongSpans` 与 `urlSpans` 共用。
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
