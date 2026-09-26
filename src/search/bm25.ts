/**
 * BM25 打分与 fuzzy 词项扩展（DESIGN M4 search §5，裁定 3）。
 * k1=1.2（Elasticsearch 8.x/Lucene 9+ 默认值）、b=0：单文档场景里章节长度差异是结构特征
 * 而非噪声，不惩罚长章节——b=0 时长度归一项不存在，avgdl 整个不用算，函数签名里也就没有它。
 * "先 BM25、零命中再 fuzzy 兜底、不混合打分"的管线在 searchIndex.ts，这里只有纯函数。
 * k1 与结构评分器的 HEADING_DENSITY_CAP 等同属算法校准常量，按仓惯例留在模块内（取值依据见 IMPL）。
 */

import { CJK_RUN } from "./tokenizer.js";

/** 裁定 3：k1 控制词频饱和速度（tf 越大增量越小，趋于 k1+1 倍 idf） */
export const BM25_K1 = 1.2;
/** 裁定 3：长度归一取消。保留导出仅为"这个旋钮存在过且被定为 0"留证 */
export const BM25_B = 0;

/**
 * Lucene 风格 idf：ln(1 + (N - df + 0.5) / (df + 0.5))，在 df ≤ N 时恒正。
 * 经典 Robertson idf 在 df > N/2 时变负——"的"这种遍布各节的词会给命中文档倒扣分，必须避开。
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

/** Levenshtein 编辑距离（两行 DP）。按码位比较，CJK 字与 emoji 代理对不按 UTF-16 码元切半 */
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

/** fuzzy 容忍度：≤4 码位允许 1 编辑，更长允许 2 编辑（短词的 1 编辑邻域已经极大） */
export function maxEditsFor(term: string): number {
  return Array.from(term).length <= 4 ? 1 : 2;
}

/**
 * 单个查询词最多扩展出多少个近邻词。防爆闸：1 编辑邻域对高频短词可能有几十个，
 * 全放进来会把兜底层变成噪声层；截断按"距离近优先、同距字典序"保证确定性。
 */
export const FUZZY_MATCH_CAP = 10;

/**
 * 该词是否进 fuzzy 兜底（2026-09-27 裁定②：CJK 词不扩展）。编辑距离对英文≈拼写错误模型，
 * 对 CJK 不成立——换一个字是"另一个词"（"界湖"的 1-编辑邻域是"界河/界限"），且首码位闸
 * 恰好挡住中文错字的常见位置；本工具的调用方是 Agent，错别字极少，中文零命中就给诚实的空。
 * 词长 < 2 同不扩展：单字符的 1 编辑邻域等于半个字表，无精度可言。
 */
export function fuzzyExpandable(term: string): boolean {
  return Array.from(term).length >= 2 && !CJK_RUN.test(term);
}

/**
 * fuzzy 词项扩展（裁定 3 的兜底层；裁定②起仅 ASCII 词）：在词表里找编辑距离 ≤ 阈值的变体词。
 * 两道剪枝：①长度差 > 阈值的不可能达阈值，跳过 DP；②**首码位必须相同**——
 * 拼写变体极少错在首字母，这道闸把短词爆炸剪掉。
 * 精确命中（距离 0）是 BM25 层的事，这里只捡变体。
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
