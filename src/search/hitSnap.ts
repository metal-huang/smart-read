/**
 * 切点三档吸附（v2.1 统一版）：①句子边界 ②子句标点 ③词首。
 * 每档一律先向外找（半径 ≤EXPAND_SLACK 码位/侧，窗口变宽、信息做加法），向外全落空
 * 再向内找（不设半径，只受不越过命中区间约束，窗口变窄、信息做减法）。
 * 三档全落空且切点落拉丁词内部 ⇒ 词完整性：≤64 外扩到词边界保词；>64 内缩越过整词
 * 落另一端词边界，整词进省略侧。左右切口对称（同一套距离判定）。
 * 一行一份吸附环境（SnapEnv），行内各缘共用；候选位置全部转成码位、升序。
 */
import type { CpText } from "./text.js";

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

export function buildSnapEnv(text: CpText, wordStartsFn?: (text: string) => Set<number>): SnapEnv {
  const toCp = (list: number[]): number[] =>
    [...new Set(list.map((i) => text.cpAt(i)).filter((v): v is number => v !== undefined))].sort((a, b) => a - b);
  const bounds = sentenceBounds(text.raw);
  const clause: number[] = [];
  for (const m of text.raw.matchAll(CLAUSE_PUNCT)) clause.push((m.index ?? 0) + 1);
  return {
    sentStarts: toCp(bounds.starts),
    sentEnds: toCp(bounds.ends),
    clause: toCp(clause),
    words: wordStartsFn ? toCp([...wordStartsFn(text.raw)]) : [],
    len: text.len,
  };
}

/**
 * 吸附半径（码位，2026-10-13 拍板）：三档吸附向外搜索与词完整性外扩共用同一上限。
 * 与 330=202+2×64 推导及让位终止性论证同口径。向内不设半径。
 * 覆盖合法标识符与短路径；只对拉丁词生效（中文逐字可读，不扩）。
 */
export const EXPAND_SLACK = 64;

/** 拉丁词字符（词完整性的判定面：切点两侧都在此集合内才算落词内部） */
const WORD_CHAR_RE = /[a-zA-Z0-9_]/;

function isWordChar(text: CpText, i: number): boolean {
  return WORD_CHAR_RE.test(text.charAt(i));
}

/** 左缘向外（左移）：在 [edge−slack, edge) 内找最近候选（最靠右的那个）。无则原样 */
function snapOutLeft(edge: number, cands: number[], slack: number): number {
  const lo = edge - slack;
  let best = -1;
  for (const c of cands) {
    if (c >= edge) break;
    if (c >= lo) best = c;
  }
  return best < 0 ? edge : best;
}

/** 右缘向外（右移）：在 (edge, edge+slack] 内找最近候选（最靠左的那个）。无则原样 */
function snapOutRight(edge: number, cands: number[], slack: number): number {
  const hi = edge + slack;
  for (const c of cands) {
    if (c > hi) break;
    if (c > edge) return c;
  }
  return edge;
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

/**
 * 词完整性左切口（对称统一）：切点落拉丁词内部时向左扫到词头 ws。
 * edge−ws ≤ EXPAND_SLACK ⇒ 外扩到 ws（保词完整）；
 * >64 ⇒ 内缩，切点越过整词落到词尾 we（恰是词边界），整词进省略侧。
 * 返回 null 表示切点处非拉丁词字符，不吸附。
 */
function wordIntegrityLeft(text: CpText, edge: number): number | null {
  if (edge <= 0 || edge > text.len) return null;
  if (!isWordChar(text, edge - 1)) return null;
  let ws = edge;
  while (ws > 0 && isWordChar(text, ws - 1)) ws--;
  if (edge - ws <= EXPAND_SLACK) return ws;
  let we = edge;
  while (we < text.len && isWordChar(text, we)) we++;
  return we;
}

/**
 * 词完整性右切口（对称统一）：切点落拉丁词内部时向右扫到词尾 we。
 * we−edge ≤ EXPAND_SLACK ⇒ 外扩到 we（保词完整）；
 * >64 ⇒ 内缩，切点越过整词落到词头 ws（恰是词边界），整词进省略侧。
 * 返回 null 表示切点处非拉丁词字符，不吸附。
 */
function wordIntegrityRight(text: CpText, edge: number): number | null {
  if (edge < 0 || edge >= text.len) return null;
  if (!isWordChar(text, edge)) return null;
  let we = edge;
  while (we < text.len && isWordChar(text, we)) we++;
  if (we - edge <= EXPAND_SLACK) return we;
  let ws = edge;
  while (ws > 0 && isWordChar(text, ws - 1)) ws--;
  return ws;
}

/** 未吸附哨兵（内外缩需 clamp 命中边界，无法用「返回值==edge」判未吸附） */
export const NO_SNAP = -1;

/** 吸附入参（单组与多组片段缘同用） */
export interface SnapEdgeInput {
  text: CpText;
  edge: number;
  env: SnapEnv;
}

/** 左缘吸附入参 */
export interface SnapEdgeLInput extends SnapEdgeInput {
  /** 命中起点（不越过） */
  hitStart: number;
  /** 左缘可到的最小值（行首 0；多组片段间为相邻被丢组边界之外） */
  loBound: number;
}

/** 右缘吸附入参 */
export interface SnapEdgeRInput extends SnapEdgeInput {
  /** 命中终点（不越过） */
  hitEnd: number;
  /** 右缘可到的最大值（行尾 env.len；多组片段间为相邻被丢组边界之外） */
  hiBound: number;
}

/**
 * 左缘吸附（v2.1 统一）：三档先向外（半径 64/侧，不越过 loBound），落空再向内（不越过 hitStart），
 * 再落空且切点落拉丁词内部 ⇒ 词完整性（≤64 外扩到词头；>64 内缩越过整词落词尾）。
 * 词完整性内缩结果钳到 [hitStart, edge]（内缩不越过命中起点）。
 * 全程落点 ∈ [loBound, edge] ∪ 内缩域。未吸附回 NO_SNAP。
 */
export function snapEdgeL(input: SnapEdgeLInput): number {
  const { text, edge, hitStart, env, loBound } = input;
  for (const cands of [env.sentStarts, env.clause, env.words]) {
    const snapped = snapOutLeft(edge, cands, EXPAND_SLACK);
    if (snapped !== edge && snapped >= loBound) return snapped;
  }
  for (const cands of [env.sentStarts, env.clause, env.words]) {
    const snapped = snapInLeft(edge, hitStart, cands);
    if (snapped !== edge) return snapped;
  }
  const w = wordIntegrityLeft(text, edge);
  if (w === null) return NO_SNAP;
  if (w < edge) return Math.max(loBound, w); // 外扩：左缘左移，窗口变宽
  // 内缩：w > edge，左缘右移越过整词落词尾。落点须 ≤ hitStart（窗口仍含命中区间）。
  return Math.min(w, hitStart);
}

/**
 * 右缘吸附（v2.1 统一）：三档先向外（半径 64/侧，不越过 hiBound），落空再向内（不越过 hitEnd），
 * 再落空且切点落拉丁词内部 ⇒ 词完整性（≤64 外扩到词尾；>64 内缩越过整词落词头）。
 * 词完整性内缩结果钳到 [hitEnd, edge]（内缩不越过命中终点）。
 * 全程落点 ∈ [edge, hiBound] ∪ 内缩域。未吸附回 NO_SNAP。
 */
export function snapEdgeR(input: SnapEdgeRInput): number {
  const { text, edge, hitEnd, env, hiBound } = input;
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapOutRight(edge, cands, EXPAND_SLACK);
    if (snapped !== edge && snapped <= hiBound) return snapped;
  }
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapInRight(edge, hitEnd, cands);
    if (snapped !== edge) return snapped;
  }
  const w = wordIntegrityRight(text, edge);
  if (w === null) return NO_SNAP;
  if (w > edge) return Math.min(hiBound, w); // 外扩：右缘右移，窗口变宽
  // 内缩：w < edge，右缘左移越过整词落词头。落点须 ≥ hitEnd（窗口仍含命中区间）。
  return Math.max(w, hitEnd);
}
