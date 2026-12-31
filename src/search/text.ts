/**
 * 行内码位坐标架（取窗管线用）：`CpText` / `buildCpText`。
 * 按码位下标切片、取字符与回映 lower 形 UTF-16 下标，不切半 Astral 代理对字符。
 * 无代理对时走 O(1) 原串视图快路；含代理对时只记录代理对起点数组并二分换算（O(log k)）。
 */
export interface CpText {
  readonly raw: string;
  /** 总码位数 */
  readonly len: number;
  /** 按码位区间 [l, r) 取原文（快路 O(1) 视图；慢路映射换算） */
  slice(l: number, r: number): string;
  /** 码位下标的完整字符（代理对取整码位；越界返回空串） */
  charAt(i: number): string;
  /** lower 形的 UTF-16 下标 → 行的码位下标（collectSpans 定位用；低位半区或越界返回 undefined） */
  cpAt(unit: number): number | undefined;
}

/** 合法代理对（高位 U+D800–U+DBFF 紧跟低位 U+DC00–U+DFFF）：快路探测用。孤悬代理对不匹配（单码元=单码位，无需映射） */
const PAIR_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;
/** 同上，g 版供 matchAll 扫起点 */
const PAIR_RE_G = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

/** 二分：pairs 中严格小于 unit 的元素个数（pairs 升序） */
function pairsBeforeUnit(pairs: number[], unit: number): number {
  let lo = 0;
  let hi = pairs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pairs[mid] < unit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 二分：码位序严格小于 cp 的代理对个数。对 p（0 起序号）占码位 pairs[p]−p，该值严格递增，可二分。
 * cp 恰落在某对的码位上时该对不计入（对自身之前才有 +1 码元偏移）。
 */
function pairsBeforeCp(pairs: number[], cp: number): number {
  let lo = 0;
  let hi = pairs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pairs[mid] - mid < cp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function buildCpText(raw: string): CpText {
  if (!PAIR_RE.test(raw)) {
    return {
      raw,
      len: raw.length,
      slice: (l, r) => raw.substring(l, r),
      charAt: (i) => (i >= 0 && i < raw.length ? raw[i] : ""),
      cpAt: (unit) => (unit >= 0 && unit < raw.length ? unit : undefined),
    };
  }
  const pairs: number[] = [];
  for (const m of raw.matchAll(PAIR_RE_G)) pairs.push(m.index);
  const len = raw.length - pairs.length;
  return {
    raw,
    len,
    slice: (l, r) => raw.substring(l + pairsBeforeCp(pairs, l), r + pairsBeforeCp(pairs, r)),
    charAt: (i) => {
      if (i < 0 || i >= len) return "";
      const u = i + pairsBeforeCp(pairs, i);
      return raw.substring(u, u + ((raw.codePointAt(u) ?? 0) > 0xffff ? 2 : 1));
    },
    cpAt: (unit) => {
      if (unit < 0 || unit >= raw.length) return undefined;
      const c = pairsBeforeUnit(pairs, unit);
      // 低位半区（前一对的第二个码元）：无码位起点，undefined（与旧 buildCpMap 同口径）
      if (c > 0 && pairs[c - 1] === unit - 1) return undefined;
      return unit - c;
    },
  };
}
