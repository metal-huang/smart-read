/**
 * 文本码位工具：按码位截取与行内码位坐标架。
 * 标题/正文可能含 emoji 代理对（Astral 字符占 2 个 UTF-16 码元），一律按码位切，不切半个字符。
 */

/** 按码位取前 n 个字符（不按 UTF-16 码元切半）；是否追加省略号由调用方决定。
 *  单遍 codePointAt 走位，零中间分配（旧实现 Array.from 物化整个数组，超长行上是纯浪费）。 */
export function takeChars(text: string, n: number): string {
  let i = 0;
  let cp = 0;
  while (i < text.length && cp < n) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    cp++;
  }
  return i >= text.length ? text : text.substring(0, i);
}

/** 码位数（零分配单遍；上下文行只要长度判定时用，不造数组） */
export function cpLength(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length;) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    n++;
  }
  return n;
}

/**
 * 行内码位坐标架（取窗管线用）：按码位下标切片、取字符、lower 形下标回映，不物化码位数组。
 *
 * 快路（行内无代理对——现实语料绝大多数）：码位下标==UTF-16 下标，slice 即 substring
 * （V8 sliced string 视图，O(1) 不复制内容），零额外内存。
 * 慢路（含 Astral 字符）：偏移量数组——emoji 稀疏（k≪行长），只记代理对起点，双向换算
 * 二分 O(log k)；较全量 Map 轻一个量级且缓存友好（2026-10-12 外部评审建议，替代双 Map 初版）。
 * 旧行为（Array.from 全行物化）在慢路等价替代，语义一致（低位半区 unit → undefined 同旧口径）。
 */
export interface CpText {
  readonly raw: string;
  /** 总码位数 */
  readonly len: number;
  /** 按码位区间 [l, r) 取原文（快路 O(1) 视图；慢路映射换算） */
  slice(l: number, r: number): string;
  /** 码位下标的完整字符（代理对取整码位；越界返回空串） */
  charAt(i: number): string;
  /** lower 形的 UTF-16 下标 → 行的码位下标（collectSpans 定位用；越界 undefined。
   *  大小写变换改变码元长度的奇异字符下近似成立，窗口仍落命中邻域——与旧 buildCpMap 同口径） */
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
