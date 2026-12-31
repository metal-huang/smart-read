/**
 * 命中行聚焦取窗：
 * - 间隔 ≤ FOCUS_GAP 码位的相邻命中合并为一组连续展示；
 * - 单组居中取窗并将贴边剩余预算滑给另一侧；
 * - 多组保首尾并均匀采样中间组，被丢区间输出 `…[+N matches]…`（跨度 ≤ SHORT_CIRCUIT 直连）；
 * - 片段截断缘经三档吸附与词完整性处理，外扩越过被丢组时转为展示直至不动点；
 * - 整行不超过 `lineChars + 2 * EXPAND_SLACK` 码位，无法装下时退回行首截断。
 */
import { NO_SNAP, snapEdgeL, snapEdgeR, EXPAND_SLACK, type SnapEnv } from "./hitSnap.js";
import type { CpText } from "./text.js";

/** 命中出现间隔 ≤ FOCUS_GAP 码位视作相邻，合并成一组连续展示（不省略） */
const FOCUS_GAP = 20;

/** 每组上下文配额下限（码位）：低于此值时组窗仅剩命中词本身 */
const QUOTA_MIN = 4;

/** 计数标记 `…[+N matches]…` 规划期预算预留（码位，实装期按实际长度核） */
const MARKER_RESERVE = 15;

/** 被丢跨度 ≤ SHORT_CIRCUIT 码位直连不标，避免省略标记比省掉的内容更长 */
const SHORT_CIRCUIT = 16;

/** 一组连续展示的命中：[a,b) 码位区间；n = 组内命中次数 */
export interface HitGroup {
  a: number;
  b: number;
  n: number;
}

/** 相邻出现间隔 ≤ FOCUS_GAP 合并成组（组内连续展示，不省略） */
export function mergeGroups(spans: Array<[number, number]>): HitGroup[] {
  const groups: HitGroup[] = [];
  for (const [a, b] of spans) {
    const last = groups[groups.length - 1];
    if (last && a - last.b <= FOCUS_GAP) {
      last.b = Math.max(last.b, b);
      last.n++;
    } else groups.push({ a, b, n: 1 });
  }
  return groups;
}

/**
 * 单组取窗：以组中点为中心前后均分取窗，两端钳位后将贴边剩余预算滑给另一侧，
 * 再对非贴边截断缘做三档吸附与词完整性保护。
 */
export function singleWindow(text: CpText, group: HitGroup, lineChars: number, env: SnapEnv): string {
  const focus = Math.floor((group.a + group.b) / 2);
  let l = Math.max(0, focus - Math.floor(lineChars / 2));
  let r = Math.min(text.len, l + lineChars);
  // 贴边预算滑动：距行首或行尾不足半窗时把剩余宽度滑向另一侧
  if (l === 0) {
    r = Math.min(text.len, lineChars);
  } else if (r === text.len) {
    l = Math.max(0, r - lineChars);
  }
  if (l > 0) {
    const snappedL = snapEdgeL({ text, edge: l, hitStart: group.a, env, loBound: 0 });
    if (snappedL !== NO_SNAP) l = snappedL;
  }
  if (r < text.len) {
    const snappedR = snapEdgeR({ text, edge: r, hitEnd: group.b, env, hiBound: env.len });
    if (snappedR !== NO_SNAP) r = snappedR;
  }
  return `${l > 0 ? "…" : ""}${text.slice(l, r)}${r < text.len ? "…" : ""}`;
}

/** 取窗计划：中间组的组索引（kept = [0, ...middles, ...(tail ? [末组] : [])]）、上下文配额与采样距离 */
interface Plan {
  middles: number[];
  /** 末组是否参装（预算收缩时降为 false——行尾降计数标记） */
  tail: boolean;
  /** 每组上下文配额（码位，两侧均摊） */
  ctx: number;
  /** 中间组索引 → 离采样点距离（让位次序：最远先丢） */
  dist: Map<number, number>;
}

/** 离采样点最近的中间组（点到组区间的距离，组内为 0）；无中间组时 index=-1 */
function nearestMiddle(groups: HitGroup[], point: number): { index: number; dist: number } {
  let index = -1;
  let dist = Number.MAX_SAFE_INTEGER;
  for (let j = 1; j < groups.length - 1; j++) {
    const g = groups[j];
    const d = point < g.a ? g.a - point : point > g.b ? point - g.b : 0;
    if (d < dist) {
      dist = d;
      index = j;
    }
  }
  return { index, dist };
}

/**
 * 首尾间等分 K−1 段，每段取离等分点最近的中间组进候选（同组命中多个采样点只留一次，距离取最小）。
 */
function sampleMiddles(groups: HitGroup[], k: number): { mids: number[]; dist: Map<number, number> } {
  const from = groups[0].b;
  const to = groups[groups.length - 1].a;
  const dist = new Map<number, number>();
  for (let p = 1; p <= k - 2; p++) {
    const point = from + Math.round(((to - from) * p) / (k - 1));
    const near = nearestMiddle(groups, point);
    if (near.index >= 0 && near.dist < (dist.get(near.index) ?? Number.MAX_SAFE_INTEGER)) {
      dist.set(near.index, near.dist);
    }
  }
  return { mids: [...dist.keys()].sort((x, y) => x - y), dist };
}

/**
 * 配额定 K：扣除命中跨度与标记预留后求满足 QUOTA_MIN 的最大保留组数 K；
 * 无法满足 3 组时退为仅保首尾（再由让位循环逐级收缩）。
 */
function planKept(groups: HitGroup[], lineChars: number): Plan {
  const total = groups.reduce((sum, g) => sum + (g.b - g.a), 0);
  const quota = (k: number): number => Math.floor((lineChars - total - (k + 1) * MARKER_RESERVE - 2) / k);
  let k = groups.length;
  while (k >= 3 && quota(k) < QUOTA_MIN) k--;
  if (k >= 3 || quota(2) >= QUOTA_MIN) {
    const sampled =
      k === groups.length
        ? {
            mids: Array.from({ length: groups.length - 2 }, (_, i) => i + 1),
            dist: new Map<number, number>(),
          }
        : sampleMiddles(groups, k);
    return { middles: sampled.mids, tail: true, ctx: quota(k), dist: sampled.dist };
  }
  return { middles: [], tail: true, ctx: 0, dist: new Map() };
}

/**
 * 让位次序：丢离采样点最远的中间组 → 上下文配额砍半 → 丢尾组 → 放弃（退行首截）。
 * 外扩上限固定，每轮总长严格收缩，必终止。
 */
function shrinkPlan(plan: Plan): boolean {
  if (plan.middles.length > 0) {
    let worst = 0;
    for (let i = 1; i < plan.middles.length; i++) {
      if (
        (plan.dist.get(plan.middles[i]) ?? Number.MAX_SAFE_INTEGER) >=
        (plan.dist.get(plan.middles[worst]) ?? Number.MAX_SAFE_INTEGER)
      ) {
        worst = i;
      }
    }
    plan.middles.splice(worst, 1);
    return true;
  }
  if (plan.ctx > 0) {
    plan.ctx = Math.floor(plan.ctx / 2);
    return true;
  }
  if (plan.tail) {
    plan.tail = false;
    return true;
  }
  return false;
}

/** 组窗规划初值：上下文配额两侧均摊，窗缘 clamp 到相邻被丢组边界 */
function groupWindows(groups: HitGroup[], kept: number[], ctx: number, env: SnapEnv): Array<[number, number]> {
  const isKept = new Set(kept);
  const nextDrop = new Array<number>(groups.length).fill(env.len);
  for (let i = groups.length - 1, na = env.len; i >= 0; i--) {
    nextDrop[i] = na;
    if (!isKept.has(i)) na = groups[i].a;
  }
  const wins: Array<[number, number]> = [];
  for (let i = 0, pb = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!isKept.has(i)) {
      pb = g.b;
      continue;
    }
    wins.push([Math.max(pb, g.a - Math.floor(ctx / 2)), Math.min(nextDrop[i], env.len, g.b + Math.ceil(ctx / 2))]);
  }
  return wins;
}

/** 渲染段：frag=true 原文片段；false=被丢区间（短路直连 / 计数标记 / 裸 …） */
interface Section {
  frag: boolean;
  l: number;
  r: number;
  /** 区间内被丢组的命中次数之和（frag 恒 0） */
  n: number;
}

interface Frag {
  l: number;
  r: number;
  first: number;
  last: number;
}

/** 重叠窗连成片段（不印省略） */
function linkFrags(kept: number[], wins: Array<[number, number]>): Frag[] {
  const frags: Frag[] = [];
  kept.forEach((gi, rank) => {
    const [l, r] = wins[rank];
    const last = frags[frags.length - 1];
    if (last && l <= last.r) {
      last.r = Math.max(last.r, r);
      last.last = gi;
    } else frags.push({ l, r, first: gi, last: gi });
  });
  return frags;
}

/**
 * 吸附后重叠片段再合并：防止相邻片段外扩后相互越过导致重复渲染，保证 `sectionsOf` 输入片段两两不相交。
 */
function coalesceFrags(frags: Frag[]): Frag[] {
  const out: Frag[] = [];
  for (const f of frags) {
    const last = out[out.length - 1];
    if (last && f.l <= last.r) {
      last.r = Math.max(last.r, f.r);
      last.last = f.last;
    } else out.push({ l: f.l, r: f.r, first: f.first, last: f.last });
  }
  return out;
}

/** 片段两缘走统一切口流程：三档先向外后向内，再落空词完整性 */
function snapFragEdges(frags: Frag[], groups: HitGroup[], env: SnapEnv, text: CpText): void {
  for (const f of frags) {
    if (f.l > 0) {
      const s = snapEdgeL({ text, edge: f.l, hitStart: groups[f.first].a, env, loBound: 0 });
      if (s !== NO_SNAP) f.l = s;
    }
    if (f.r < env.len) {
      const s = snapEdgeR({ text, edge: f.r, hitEnd: groups[f.last].b, env, hiBound: env.len });
      if (s !== NO_SNAP) f.r = s;
    }
  }
}

/**
 * 外扩撞省略区间处理：
 * - 落点进入被丢组内部时 clamp 到该组外边界；
 * - 越过被丢组时将该组加入转展示集合返回。
 */
function resolveOmissionCollision(frags: Frag[], groups: HitGroup[], kept: Set<number>): Set<number> {
  const extra = new Set<number>();
  const skip = (gi: number): boolean => kept.has(gi) || extra.has(gi);
  for (const f of frags) {
    // 左缘向左扫：越过被丢组（f.l ≤ g.a）⇒ 转展示；撞进组内（g.a < f.l < g.b）⇒ clamp 到组外
    for (let gi = f.first - 1; gi >= 0 && !skip(gi); gi--) {
      const g = groups[gi];
      if (f.l <= g.a) extra.add(gi);
      else if (f.l < g.b) f.l = g.b;
    }
    // 右缘向右扫：越过被丢组（f.r ≥ g.b）⇒ 转展示；撞进组内（g.a < f.r < g.b）⇒ clamp 到组外
    for (let gi = f.last + 1; gi < groups.length && !skip(gi); gi++) {
      const g = groups[gi];
      if (f.r >= g.b) extra.add(gi);
      else if (f.r > g.a) f.r = g.a;
    }
  }
  return extra;
}

/** fragmentsOf 入参 */
interface FragmentsInput {
  groups: HitGroup[];
  kept: number[];
  wins: Array<[number, number]>;
  env: SnapEnv;
  text: CpText;
}

/**
 * 合并重叠窗、吸附片段边缘并消解与被丢组的碰撞（外扩越过被丢组时转展示并合并吃穿区间）。
 */
function fragmentsOf(input: FragmentsInput): { frags: Frag[]; extraKept: Set<number> } {
  const { groups, kept, wins, env, text } = input;
  const linked = linkFrags(kept, wins);
  snapFragEdges(linked, groups, env, text);
  const frags = coalesceFrags(linked);
  const extraKept = resolveOmissionCollision(frags, groups, new Set(kept));
  if (extraKept.size === 0) return { frags, extraKept };
  // 把转展示的组合并回片段
  const allKept = [...kept, ...extraKept].sort((x, y) => x - y);
  const merged: Frag[] = [];
  for (const gi of allKept) {
    const g = groups[gi];
    const last = merged[merged.length - 1];
    // 转展示组用自身跨度，原保留组用吸附后的缘
    const orig = frags.find((f) => f.first <= gi && gi <= f.last);
    const l = orig ? orig.l : g.a;
    const r = orig ? orig.r : g.b;
    if (last && l <= last.r) {
      last.r = Math.max(last.r, r);
      last.last = gi;
    } else merged.push({ l, r, first: gi, last: gi });
  }
  return { frags: merged, extraKept };
}

function sumMatches(groups: HitGroup[], from: number, to: number): number {
  let n = 0;
  for (let k = from; k < to; k++) n += groups[k].n;
  return n;
}

/** 片段间被丢区间合并计数（连续被丢区间合成一段），首尾被截侧同规则 */
function sectionsOf(groups: HitGroup[], frags: Frag[], len: number): Section[] {
  const secs: Section[] = [];
  let cursor = 0;
  let prevLast = -1;
  for (const f of frags) {
    if (f.l > cursor) secs.push({ frag: false, l: cursor, r: f.l, n: sumMatches(groups, prevLast + 1, f.first) });
    secs.push({ frag: true, l: f.l, r: f.r, n: 0 });
    cursor = f.r;
    prevLast = f.last;
  }
  if (cursor < len) secs.push({ frag: false, l: cursor, r: len, n: sumMatches(groups, prevLast + 1, groups.length) });
  return secs;
}

/** 被丢区间文本：跨度 ≤ SHORT_CIRCUIT 直连；N ≥ 1 用计数标记，纯语境缺口用裸 … */
function omissionMark(text: CpText, sec: Section): string {
  if (sec.r - sec.l <= SHORT_CIRCUIT) return text.slice(sec.l, sec.r);
  return sec.n > 0 ? `…[+${sec.n} matches]…` : "…";
}

function sectionsText(text: CpText, secs: Section[]): string {
  return secs.map((sec) => (sec.frag ? text.slice(sec.l, sec.r) : omissionMark(text, sec))).join("");
}

/** 渲染长度（码位）＝Σ片段宽 + Σ标记实长，与 sectionsText 逐字一致 */
function sectionsLen(secs: Section[]): number {
  let sum = 0;
  for (const sec of secs) {
    if (sec.frag) sum += sec.r - sec.l;
    else if (sec.r - sec.l <= SHORT_CIRCUIT) sum += sec.r - sec.l;
    else sum += sec.n > 0 ? 13 + String(sec.n).length : 1;
  }
  return sum;
}

/** 行首截断兜底：无字面出现 / 首组超长 / 预算收缩后仍装不下时使用 */
export function headTruncated(text: CpText, lineChars: number): string {
  return `${text.slice(0, lineChars)}…`;
}

/**
 * 多组取窗：首尾必保 + 中间均匀采样，片段缘统一吸附。
 * 总长不超过 `lineChars + 2 * EXPAND_SLACK` 即交付，否则按让位次序收缩，穷尽时退回行首截断。
 */
export function multiSection(text: CpText, groups: HitGroup[], lineChars: number, env: SnapEnv): string {
  const softCap = lineChars + 2 * EXPAND_SLACK;
  const plan = planKept(groups, lineChars);
  for (;;) {
    // 越组转展示迭代至不动点，确保片段与被丢区间零重叠、被丢命中计数准确
    let kept = [0, ...plan.middles, ...(plan.tail ? [groups.length - 1] : [])];
    let frags: Frag[] = [];
    for (let round = 0; round <= groups.length; round++) {
      const wins = groupWindows(groups, kept, plan.ctx, env);
      const r = fragmentsOf({ groups, kept, wins, env, text });
      frags = r.frags;
      if (r.extraKept.size === 0) break;
      kept = [...new Set([...kept, ...r.extraKept])].sort((x, y) => x - y);
    }
    const secs = sectionsOf(groups, frags, env.len);
    if (sectionsLen(secs) <= softCap) return sectionsText(text, secs);
    if (!shrinkPlan(plan)) return headTruncated(text, lineChars);
  }
}
