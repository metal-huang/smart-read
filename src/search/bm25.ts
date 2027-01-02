/**
 * BM25 打分与 fuzzy 词项扩展（纯函数模块）。
 * k1=1.2、b=0：单文档内章节长度差异属于结构特征而非噪声，不惩罚长章节，无需长度归一化项。
 */

import { cpExceeds } from "../util/text/codePoints.js";
import { CJK_RUN } from "../util/text/tokenizer.js";

/** 控制词频饱和速度（tf 越大增量越小，趋于 k1+1 倍 idf）；长度归一化因子 b 固定为 0 */
export const BM25_K1 = 1.2;

/**
 * Lucene 风格 idf：ln(1 + (N - df + 0.5) / (df + 0.5))，在 df ≤ N 时恒正，
 * 避免高频词（df > N/2）出现负权重。
 */
export function idf(docCount: number, docFreq: number): number {
  return Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5));
}

/** 一次查询所面对的语料统计（按文档版本随 SearchIndex 缓存） */
export interface Bm25Corpus {
  docFreq: ReadonlyMap<string, number>;
  docCount: number;
}

/**
 * 单文档对一组查询词（调用方已去重）的 BM25 分。
 * 词不在该文档出现即跳过（tf=0 不进求和）；语料里查无的词自然贡献 0。
 */
export function bm25Score(
  queryTerms: readonly string[],
  tf: ReadonlyMap<string, number>,
  corpus: Bm25Corpus,
  k1: number = BM25_K1,
): number {
  let score = 0;
  for (const term of queryTerms) {
    const f = tf.get(term);
    if (f === undefined) continue;
    const df = corpus.docFreq.get(term) ?? 0;
    score += idf(corpus.docCount, df) * ((f * (k1 + 1)) / (f + k1));
  }
  return score;
}

/** Levenshtein 编辑距离（两行 DP）。按码位比较，不按 UTF-16 码元切半代理对 */
export function editDistance(a: string, b: string): number {
  const xs = Array.from(a);
  const ys = Array.from(b);
  if (xs.length === 0) return ys.length;
  if (ys.length === 0) return xs.length;
  let prev = new Array<number>(ys.length + 1);
  let curr = new Array<number>(ys.length + 1);
  for (let j = 0; j <= ys.length; j++) prev[j] = j;
  for (let i = 1; i <= xs.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= ys.length; j++) {
      const cost = xs[i - 1] === ys[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[ys.length];
}

/** fuzzy 容忍度：≤4 码位允许 1 编辑，更长允许 2 编辑 */
export function maxEditsFor(term: string): number {
  return cpExceeds(term, 4) ? 2 : 1;
}

/** 单个查询词最多扩展出的近邻词上限（按距离升序、同距字典序截断以保证确定性） */
const FUZZY_MATCH_CAP = 10;
/**
 * 是否参与 fuzzy 扩展：仅长度 ≥2 的非 CJK 词（编辑距离仅适用于英文拼写变体，对 CJK 与单字符无意义）。
 */
export function fuzzyExpandable(term: string): boolean {
  return cpExceeds(term, 1) && !CJK_RUN.test(term);
}

/**
 * fuzzy 词项扩展（仅非 CJK 词）：在词表中找编辑距离 ≤ 阈值的变体词。
 * 两道剪枝：长度差超阈值跳过；首码位必须相同以抑制短词爆炸。精确命中（距离 0）由 BM25 主层处理。
 */
export function fuzzyExpand(term: string, vocab: ReadonlySet<string>, cap: number = FUZZY_MATCH_CAP): string[] {
  if (!fuzzyExpandable(term)) return [];
  const chars = Array.from(term);
  const maxEdits = maxEditsFor(term);
  const first = chars[0];
  const hits: Array<{ word: string; distance: number }> = [];
  for (const word of vocab) {
    if (word === term) continue;
    const wordChars = Array.from(word);
    if (Math.abs(wordChars.length - chars.length) > maxEdits) continue;
    if (wordChars[0] !== first) continue;
    const distance = editDistance(term, word);
    if (distance <= maxEdits) hits.push({ word, distance });
  }
  return hits
    .sort((a, b) => a.distance - b.distance || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0))
    .slice(0, cap)
    .map((h) => h.word);
}
