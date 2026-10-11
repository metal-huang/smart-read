/**
 * 切点三档吸附（v2.0）：①句子边界 ②子句标点 ③词首。
 * 一行一份吸附环境（SnapEnv），行内各缘共用；候选位置全部转成码位、升序；
 * 每档向内找最近且不越过命中区间，无合法候选原样返回。
 */

/** 切点三档吸附的环境（一行一份，行内各缘共用）：候选位置全部转成码位、升序 */
export interface SnapEnv {
  /** ①句子边界：段起点（左缘候选）与段终点（右缘候选） */
  sentStarts: number[];
  sentEnds: number[];
  /** ②子句标点之后的位置（切在标点之后，两缘同用） */
  clause: number[];
  /** ③词首（可插拔分词器，缺省无候选） */
  words: number[];
  /** 行长（码位） */
  len: number;
}

let sentenceSplitter: Intl.Segmenter | undefined;

/** 句子边界（UTF-16 下标）：起点=各段 start、终点=start+len；UAX #29 规则，3.14/e.g. 天然不断 */
function sentenceBounds(text: string): { starts: number[]; ends: number[] } {
  sentenceSplitter ??= new Intl.Segmenter(undefined, { granularity: "sentence" });
  const starts: number[] = [];
  const ends: number[] = [];
  for (const seg of sentenceSplitter.segment(text)) {
    starts.push(seg.index);
    ends.push(seg.index + seg.segment.length);
  }
  return { starts, ends };
}

/** 子句标点（切在标点之后）：句子档不认逗号分号，启发式补位。纯字符分类，不属结构解析（DESIGN §3 澄清） */
const CLAUSE_PUNCT = /[，；、：,;:]/g;

export function buildSnapEnv(
  raw: string,
  cpOf: Map<number, number>,
  len: number,
  wordStartsFn?: (text: string) => Set<number>,
): SnapEnv {
  const toCp = (list: number[]): number[] =>
    [...new Set(list.map((i) => cpOf.get(i)).filter((v): v is number => v !== undefined))].sort((a, b) => a - b);
  const bounds = sentenceBounds(raw);
  const clause: number[] = [];
  for (const m of raw.matchAll(CLAUSE_PUNCT)) clause.push((m.index ?? 0) + 1);
  return {
    sentStarts: toCp(bounds.starts),
    sentEnds: toCp(bounds.ends),
    clause: toCp(clause),
    words: wordStartsFn ? toCp([...wordStartsFn(raw)]) : [],
    len,
  };
}

/** 左缘向内（右移）吸到 (edge, bound) 内最近的候选；不越过命中起点。无合法候选原样返回 */
function snapInLeft(edge: number, bound: number, cands: number[]): number {
  for (const c of cands) {
    if (c >= bound) break;
    if (c > edge) return c;
  }
  return edge;
}

/** 右缘向内（左移）吸到 [bound, edge) 内最近的候选；不小于命中终点。无合法候选原样返回 */
function snapInRight(edge: number, bound: number, cands: number[]): number {
  let best = -1;
  for (const c of cands) {
    if (c >= edge) break;
    if (c >= bound) best = c;
  }
  return best < 0 ? edge : best;
}

/** 三档吸附优先级：①句子边界 ②子句标点 ③词首；每档向内找最近且不越过命中区间 */
export function snapEdgeL(edge: number, hitStart: number, env: SnapEnv): number {
  for (const cands of [env.sentStarts, env.clause, env.words]) {
    const snapped = snapInLeft(edge, hitStart, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}

export function snapEdgeR(edge: number, hitEnd: number, env: SnapEnv): number {
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapInRight(edge, hitEnd, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}
