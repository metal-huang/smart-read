/**
 * 切点三档吸附（v2.0）：①句子边界 ②子句标点 ③词首。v2.1 加词完整性外扩
 * （snapWordIntegrity / snapEdgeR 词完整性 / snapEdgeRInward，单组专用，多片段不做）。
 * 一行一份吸附环境（SnapEnv），行内各缘共用；候选位置全部转成码位、升序；
 * 每档向内找最近且不越过命中区间，无合法候选原样返回（右缘词完整性回 NO_SNAP）。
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
 * 词完整性外扩余量（码位，2026-10-11 v2.1）：三档吸附全落空、切点落拉丁词内部时——
 * 词边界到切点 ≤ 此值则切点外扩到词边界（保词完整，行级随之放行到 lineChars+2×此值）；
 * 超此值（URL 段/minified 巨串）则不吸附，保持原切点（由上层判 NO_SNAP 走兜底）。
 * 覆盖合法标识符与短路径；只对拉丁词生效（中文逐字可读，不扩）。
 */
const EXPAND_SLACK = 64;

/** 拉丁词字符（词完整性外扩的判定面：切点两侧都在此集合内才算落词内部） */
const WORD_CHAR_RE = /[a-zA-Z0-9_]/;

/**
 * 词完整性外扩（v2.1）：切点处恰是拉丁词字符（切点落词内部、三档吸附全落空）时——
 * 向外扫到词边界 wd，dist = |wd − edge| ≤ EXPAND_SLACK ⇒ 外扩到 wd（保词完整）；
 * 超余量或切点处非拉丁词字符 ⇒ 原样返回（edge）。
 * 左缘外扩恒 ≤ edge（不越过命中起点）；右缘内缩由 snapEdgeR 钳到下一保留命中组起点、行尾。
 * 只判拉丁词（中文逐字可读，不扩）；外扩不进让位循环，行级随之放宽到 lineChars+2×EXPAND_SLACK。
 */
function isWordChar(text: CpText, i: number): boolean {
  return WORD_CHAR_RE.test(text.charAt(i));
}

/** 左缘词完整性：切点落拉丁词内部时向左扫到词头，≤EXPAND_SLACK 则外扩保词，否则原样返回 */
function snapWordIntegrityL(text: CpText, edge: number): number {
  if (!isWordChar(text, edge)) return edge;
  let i = edge;
  while (i > 0 && isWordChar(text, i - 1)) i--;
  return edge - i <= EXPAND_SLACK ? i : edge;
}

/** 右缘词完整性：切点落拉丁词内部时向右扫到词尾+1，≤EXPAND_SLACK 则外扩保词，否则原样返回 */
function snapWordIntegrityR(text: CpText, edge: number): number {
  if (!isWordChar(text, edge)) return edge;
  let i = edge;
  while (i < text.len && isWordChar(text, i)) i++;
  if (process.env.DEBUG_WI) console.error("  WI-R edge", edge, "i", i, "dist", i - edge, "len", text.len);
  return i - edge <= EXPAND_SLACK ? Math.min(i, text.len) : edge;
}

/** 词完整性外扩（v2.1）：切点落拉丁词内部、三档吸附全落空时，按 left 分派左右扫描保词完整 */
function snapWordIntegrity(text: CpText, edge: number, left: boolean): number {
  return left ? snapWordIntegrityL(text, edge) : snapWordIntegrityR(text, edge);
}

/** 三档吸附优先级：①句子边界 ②子句标点 ③词首；每档向内找最近且不越过命中区间 */
export function snapEdgeL(edge: number, hitStart: number, env: SnapEnv): number {
  for (const cands of [env.sentStarts, env.clause, env.words]) {
    const snapped = snapInLeft(edge, hitStart, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}

/** 未吸附哨兵（右缘内缩需 clamp 命中终点/下一保留组，无法用「返回值==edge」判未吸附） */
export const NO_SNAP = -1;

/** 右缘纯向内三档吸附（句子→子句→词首），无词完整性外扩：多片段片段缘与单组初值用——
 *  外扩会吞被丢区间/间隙撑爆行级上限触发 shrink 丢组，多片段不做；单组 singleWindow 三档落空后才外扩。 */
export function snapEdgeRInward(edge: number, hitEnd: number, env: SnapEnv): number {
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapInRight(edge, hitEnd, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}

/** 右缘吸附入参（v2.1 单组专用） */
export interface SnapEdgeRInput {
  text: CpText;
  edge: number;
  hitEnd: number;
  env: SnapEnv;
  /** 下一保留命中组起点（单组无后续组时传行尾 env.len） */
  nextGroupStart: number;
}

/**
 * 右缘吸附（v2.1 单组专用，三档 + 词完整性）：三档向内；全落空且切点落拉丁词内部 → 词完整性外扩。
 * 外扩只向右动（w > edge）且不越过下一保留命中组起点（nextGroupStart）——否则会吞掉中间被丢组；
 * 不越过命中终点（hitEnd）、行尾（env.len）。未吸附回 NO_SNAP。
 */
export function snapEdgeR(input: SnapEdgeRInput): number {
  const { text, edge, hitEnd, env, nextGroupStart } = input;
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapInRight(edge, hitEnd, cands);
    if (snapped !== edge) return snapped;
  }
  const w = snapWordIntegrity(text, edge, false);
  if (process.env.DEBUG_WI)
    console.error(
      "snapEdgeR edge",
      edge,
      "hitEnd",
      hitEnd,
      "nextGroupStart",
      nextGroupStart,
      "w",
      w,
      "charAt",
      JSON.stringify(text.charAt(edge)),
    );
  // 无右向移动（edge 恰在词尾、分隔符、越界）⇒ 未吸附
  if (w <= edge) return NO_SNAP;
  // 外扩会把片段右端推进下一组之后（无下一组时 nextGroupStart=行尾）⇒ 吞语境撑爆行级上限，
  // 放弃外扩（回 NO_SNAP 由上层保原切点），除非 w 恰停在下一组起点（紧邻、不吞语境）
  if (w > nextGroupStart) return NO_SNAP;
  return Math.max(hitEnd, w);
}
