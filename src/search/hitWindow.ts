/**
 * 命中行聚焦取窗（2026-10-10 v2.0 终态；2026-10-11 v2.1 切口规则统一改判）。
 *
 * 命中出现间隔 ≤ FOCUS_GAP 码位视作相邻，合并成一组连续展示（不省略）。单组以组中点
 * 为中心前后均分取窗，两端钳位后贴边剩余预算滑给另一侧（距行首不足半窗 ⇒ 左缘钳 0、
 * 右缘伸满 lineChars；距行尾不足半窗 ⇒ 右缘钳行尾、左缘回伸 max(0, r−lineChars)——
 * v2.1 补，原实现左缘不回伸最多白丢半窗；滑动在规划期定窗位、吸附在外扩期定切口，
 * 两阶段独立互不覆盖，贴边侧无截断不吸附）。多组首尾必保、中间均匀采样（配额定 K +
 * 等分采样），被丢区间印 `…[+N matches]…`（N=被丢命中次数、按实长吃预算；被丢跨度
 * ≤16 直连不标）；片段两缘一律走与单组相同的切口流程（v2.1 改判：不再豁免多组）——
 * 三档吸附先向外（半径 ≤EXPAND_SLACK/侧）后向内，三档全落空且切点落拉丁词内部时
 * 词完整性外扩/内缩保词。外扩撞省略区间按「撞进即不该丢」三态：落点不进被丢组命中
 * 跨度内部；越过被丢组 ⇒ 转展示、N 递减；吃穿区间 ⇒ 片段合并、标记取消。
 * 词在小写形里也找不到、或首组命中跨度连省略号都放不下（超巨词）⇒ 退回旧行为（行首截）。
 * 命中行 ≤ lineChars+2×EXPAND_SLACK 码位（v2.1 软起点：外扩可越过 lineChars；
 * 扩后总账 ≤330 直接交付，超 330 才进让位链）。
 */
import { NO_SNAP, snapEdgeL, snapEdgeR, EXPAND_SLACK, type SnapEnv } from "./hitSnap.js";
import type { CpText } from "./text.js";

/** 命中出现间隔 ≤ FOCUS_GAP 码位视作相邻，合并成一组连续展示（不省略） */
const FOCUS_GAP = 20;

/**
 * 每组上下文配额下限（码位）：低于它的组窗只剩命中词本身，采进来不增信息量。
 * 自定标定值，未做语料实验。
 */
const QUOTA_MIN = 4;

/**
 * 计数标记 `…[+N matches]…` 的预算预留（码位）：N ≤ 99 时实长 13+len(N) ≤ 15，
 * 规划期按此预留、实装阶段按实长核——标定值。
 */
const MARKER_RESERVE = 15;

/**
 * 被丢跨度 ≤ SHORT_CIRCUIT 码位直连不标：标记本身要花 ~15 码位，省一段不比标记长的
 * 内容是负收益（假省略号短路）。自定标定值，未做语料实验。
 */
const SHORT_CIRCUIT = 16;

/** 一组连续展示的命中：[a,b) 码位区间；n=组内命中次数（计数标记 N 数的是次数不是组数） */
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
 * 单组：以组中点为中心前后均分取窗（组内多次挨着出现时窗内命中最多）。两端钳位后
 * 贴边剩余预算滑给另一侧（距行首不足半窗 ⇒ 左缘钳 0、右缘伸满 lineChars，既有；
 * 距行尾不足半窗 ⇒ 右缘钳行尾、左缘回伸 max(0, r−lineChars)，v2.1 补）。
 * 滑动在规划期定窗位；吸附在外扩期定切口落点。贴边侧无截断则不吸附。
 * 截断缘走统一切口流程：三档先向外后向内，三档全落空且切点落拉丁词内部才词完整性。
 */
export function singleWindow(text: CpText, group: HitGroup, lineChars: number, env: SnapEnv): string {
  const focus = Math.floor((group.a + group.b) / 2);
  let l = Math.max(0, focus - Math.floor(lineChars / 2));
  let r = Math.min(text.len, l + lineChars);
  // 贴边预算滑动：距行首不足半窗 ⇒ 左缘钳 0、右缘伸满（既有）；距行尾不足半窗 ⇒ 右缘钳行尾、左缘回伸（v2.1 补）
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
 * 首尾间等分 K−1 段，每段取离等分点最近的中间组进候选（同组可中多个采样点只算一次，距离取最小）。
 * 整行骨架而非行头堆料：采样点均匀铺在首尾两组之间的跨度上。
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
 * 配额定 K（v2.0）：总预算扣掉全部命中跨度、每个计数标记（MARKER_RESERVE）与首尾省略号后
 * 按组数摊得每组配额，配额低于 QUOTA_MIN 的组养不活——K 取配额仍达标的最大组数。
 * 标记数按 K+1 个保守预留（组间至多 K−1 个 + 首尾各 1 个）、跨度按全数计：只紧不松，
 * 短路与重叠省下的都是余量。K 养不活 3 组时降级为首尾直保（配额归零，让位循环再逐级收缩）。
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
 * 让位次序（v2.0）：离采样点最远的中间组 → 上下文配额砍半 → 丢尾组（行尾降计数标记）→
 * 只剩首组仍超则放弃（退行首截）。砍半插在丢尾之前：少给语境不丢命中点，定位工具命中最值钱。
 * v2.1 终止性：外扩上限 EXPAND_SLACK/侧恒定、不随配额收缩变大，故每轮总长严格小于上轮，必终止。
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

/** 组窗：上下文配额两侧均摊；窗缘 clamp 到相邻被丢组边界——被丢组整段让给省略区间，N 计数才整段准确。
 *  这是规划期初值；v2.1 起外扩期 snapFragEdges 可把窗缘推过被丢组（resolveOmissionCollision 三态）。 */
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
 * 吸附后重叠片段再合并：相邻片段的窗不相连时 linkFrags 不合并，但 snapFragEdges 可让
 * A 右缘右移、B 左缘左移相互越过（中间无被丢组时 resolveOmissionCollision 不设防），
 * sectionsOf 假设片段不相交，重叠区会重复渲染——吸附后按同一「重叠连成一段」语义再收拢
 * （对抗审查三轮 P1，与链式越组丢账同日修复）。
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
 * 外扩撞省略区间三态（撞进即不该丢）。逐片段检查左右缘与被丢组的关系：
 *   态 1：落点不得落在被丢组命中跨度内部——clamp 到被丢组边界之外。
 *   态 2：外扩越过某个被丢组（落点在组起点之左/组终点之右）⇒ 该组转展示。
 * 返回转展示的组索引集合。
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

/** fragmentsOf 入参（对象形，max-params 对齐） */
interface FragmentsInput {
  groups: HitGroup[];
  kept: number[];
  wins: Array<[number, number]>;
  env: SnapEnv;
  text: CpText;
}

/**
 * 重叠窗连成片段（不印省略）；片段两缘走与单组相同的统一切口流程（v2.1 改判：不再豁免多组）。
 * 外扩撞省略区间三态（撞进即不该丢）：
 *   态 1：落点不得落在被丢组命中跨度内部——clamp 到被丢组边界之外。
 *   态 2：外扩越过某个被丢组 ⇒ 该组转展示（首次段改），N 减其次数。
 *   态 3：两侧外扩吃穿区间 ⇒ 片段合并、标记取消。
 * 被丢组转展示后，其内部不再吸附（组窗已含命中跨度）。全程受 ≤330 约束。
 */
function fragmentsOf(input: FragmentsInput): { frags: Frag[]; extraKept: Set<number> } {
  const { groups, kept, wins, env, text } = input;
  const linked = linkFrags(kept, wins);
  snapFragEdges(linked, groups, env, text);
  const frags = coalesceFrags(linked);
  const extraKept = resolveOmissionCollision(frags, groups, new Set(kept));
  if (extraKept.size === 0) return { frags, extraKept };
  // 态 2/3：把转展示的组并回片段，吃穿区间合并
  const allKept = [...kept, ...extraKept].sort((x, y) => x - y);
  const merged: Frag[] = [];
  for (const gi of allKept) {
    const g = groups[gi];
    const last = merged[merged.length - 1];
    // 组窗：转展示组用自己的跨度；原保留组用吸附后的缘（从 frags 里找）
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

/** 片段间被丢区间合并计数（连续被丢区间天然合成一段，一个标记一笔总账）；首尾被截侧同规则 */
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

/** 被丢区间文本：跨度 ≤16 直连（短路）；N ≥ 1 用计数标记，纯语境缺口（没丢命中）用裸 … */
function omissionMark(text: CpText, sec: Section): string {
  if (sec.r - sec.l <= SHORT_CIRCUIT) return text.slice(sec.l, sec.r);
  return sec.n > 0 ? `…[+${sec.n} matches]…` : "…";
}

function sectionsText(text: CpText, secs: Section[]): string {
  return secs.map((sec) => (sec.frag ? text.slice(sec.l, sec.r) : omissionMark(text, sec))).join("");
}

/** 渲染长度（码位）＝Σ片段宽 + Σ标记实长（标记按实际码位吃预算）——与 sectionsText 逐字一致 */
function sectionsLen(secs: Section[]): number {
  let sum = 0;
  for (const sec of secs) {
    if (sec.frag) sum += sec.r - sec.l;
    else if (sec.r - sec.l <= SHORT_CIRCUIT) sum += sec.r - sec.l;
    else sum += sec.n > 0 ? 13 + String(sec.n).length : 1;
  }
  return sum;
}

/** 旧行为兜底：行首截 + 尾随 …（词在行内无字面出现 / 首组超巨词 / 预算怎么缩都装不下） */
export function headTruncated(text: CpText, lineChars: number): string {
  return `${text.slice(0, lineChars)}…`;
}

/**
 * 多组：首尾必保 + 中间均匀采样。片段缘走统一切口流程（三档先向外后向内 + 词完整性）。
 * 扩后总账 ≤ lineChars+2×EXPAND_SLACK（330）直接交付；超 330 才进让位链，
 * 怎么缩都装不下退行首截。命中行恒 ≤ lineChars+2×EXPAND_SLACK 码位。
 */
export function multiSection(text: CpText, groups: HitGroup[], lineChars: number, env: SnapEnv): string {
  const softCap = lineChars + 2 * EXPAND_SLACK;
  const plan = planKept(groups, lineChars);
  for (;;) {
    // 越组转展示迭代到不动点：每轮 extraKept 非空至少并回一个组，kept 有上界必终止；
    // 终止轮 extraKept 为空 ⇒ 片段与被丢区间零重叠，sectionsOf 的记账才整段准确
    // （旧实现只迭代一轮，第二轮的链式越组被丢弃，片段重叠重复渲染、N 记账失真——对抗审查三轮 P1）。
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
