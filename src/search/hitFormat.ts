/**
 * 命中清单的 grep 式渲染（DESIGN M4 search §3，裁定 2 改判定形；取窗算法 2026-10-10 v2.0 终态）。
 *
 * 输出形态：
 * - 命中一行一条 `行号 方式: 原文`，原文超 `lineChars` 个码位时聚焦取窗：收齐本层命中词的全部
 *   出现位置（定位在行的小写形上做，与命中判定同敏感度），多组时**首尾必保、中间均匀采样**，
 *   被丢区间印 `…[+N matches]…`（N=被丢命中次数，按实际码位吃预算）；上下文行维持行首取；
 * - 所属节变化时印锚点行 `## 标题 {起-止}`（run-length 分组，grep 多文件同款惯例；
 *   尾注只留行号对——子节数/规模是大纲"要不要展开"的决策依据，search 场景无此决策）；
 * - 降级文档（chunk）与首标题前的散行没有锚点可印，只给命中行，不硬凑；
 * - `context=N` 时命中行前后各 N 行按 grep 惯例以 `行号-原文` 给出；
 *   本身就是命中的行与已印过的行不重复当上下文印。
 *
 * 双闸先到先停：条数（调用方已把 limit 与固定上限取过 min）+ 结果文本字节数
 * （`Buffer.byteLength` 精确算；信封其余开销由调用方预扣后传入）。按"一条命中及其
 * 上下文"为一个交付单元过闸，保证游标单调、锚点不孤悬。**首单元同样过闸**（2026-10-04
 * P4 修复：旧口径"首单元无条件交付"会被 `context=50` + 宽行顶穿 40 KB——最坏 101 行
 * ×200 码位×3 字节 ≈ 60 KB）：单元内**命中行与锚点必须完整保住**，前/后上下文行在剩余
 * 预算内按离命中行从近到远装（等价于从外向内对称裁，同距先前后后）；防死锁退化为
 * "首单元至少保命中行+锚点"——命中行恒 ≤ lineChars+2 码位（v2.0 取窗下命中跨度本身占预算，
 * 候选按真预算实装、怎么缩都装不下退行首截），远小于闸，不会死锁。
 * 文本不印 section_id 与字符偏移（裁定 2 定案）。
 */
import { sliceLines } from "../pipeline/sectionIndexer.js";
import { truncateHeading } from "../pipeline/outlineRender.js";
import type { SearchHit, SearchIndex } from "./searchIndex.js";
import { takeChars } from "./text.js";

export interface HitFormatOptions {
  /** 条数闸 */
  maxHits: number;
  /** 字节闸：结果文本的 Buffer.byteLength 上限 */
  maxBytes: number;
  /** 每条命中前后各带几行上下文（0 = 只给命中行） */
  context: number;
  /** 每行原文的码位上限，超出加 `…` */
  lineChars: number;
  /**
   * 本层实际命中的词集（runSearch 回带：主层=切词去重，兜底层=fuzzy 扩展词，恒为小写）：
   * 命中行超长时收齐全部词的全部出现位置做片段取窗（定位大小写不敏感，与命中判定同敏感度）。
   * 词在行内（小写形）无出现时退回行首截；上下文行不聚焦。
   */
  terms: readonly string[];
  /**
   * 词边界函数（返回行的 UTF-16 词起点集合，wordTokenizer.wordStarts 提供）：
   * 切点三档吸附的第③档——①句子边界 ②子句标点由内置规则承担，此函数供词首兜底，
   * 可插拔分词器定界（默认 ICU，可配 jieba）——用户裁定：中文两字词不许切半，不凭感觉按字切。
   * 缺省时第③档无候选（前两档照常生效）。
   */
  wordStarts?: (text: string) => Set<number>;
}

export interface FormattedHits {
  text: string;
  /** 实际印出的命中条数 */
  shownHits: number;
  /** 命中的总条数（未受闸影响的真实值，信封的 total_hits） */
  totalHits: number;
  /** shownHits < totalHits 即真（条数闸或字节闸先到） */
  truncated: boolean;
  /**
   * context 交付统计（2026-10-06 台账 P2-9）：`requested` 是钳制后的请求值（每条前后各 N 行），
   * `lines` 是实际印出的上下文行数，`trimmed` = 有候选上下文行因字节预算没装下而被裁。
   * 注意 trimmed 只在「该行曾被考虑但预算装不下」时为真——因整单元被截断而压根没渲染到的
   * 命中不进入本统计（那由 truncated 表达）。
   */
  context: { requested: number; lines: number; trimmed: boolean };
}

/** 一次渲染的共享状态（跨命中去重与锚点 run-length 都靠它） */
interface FormatState {
  index: SearchIndex;
  opts: HitFormatOptions;
  hitLines: Set<number>;
  printed: Set<number>;
}

function lineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const clipped = takeChars(raw, s.opts.lineChars);
  return Array.from(raw).length > s.opts.lineChars ? `${clipped}…` : clipped;
}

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

/** UTF-16 下标 → 码位单遍映射（大小写变换改变码元长度的奇异字符下近似成立，窗口仍落命中邻域） */
function buildCpMap(raw: string): Map<number, number> {
  const cpOf = new Map<number, number>();
  for (let i = 0, cp = 0; i < raw.length; cp++) {
    cpOf.set(i, cp);
    i += raw.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  return cpOf;
}

/** 在行的小写形上收齐全部词的全部出现（码位区间，升序）；定位与命中判定同敏感度（对抗审查 P1） */
function collectSpans(lower: string, terms: readonly string[], cpOf: Map<number, number>): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const t of terms) {
    if (t.length === 0) continue;
    const w = Array.from(t).length;
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) {
      const start = cpOf.get(i);
      if (start !== undefined) spans.push([start, start + w]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** 一组连续展示的命中：[a,b) 码位区间；n=组内命中次数（计数标记 N 数的是次数不是组数） */
interface HitGroup {
  a: number;
  b: number;
  n: number;
}

/** 相邻出现间隔 ≤ FOCUS_GAP 合并成组（组内连续展示，不省略） */
function mergeGroups(spans: Array<[number, number]>): HitGroup[] {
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

/** 切点三档吸附的环境（一行一份，行内各缘共用）：候选位置全部转成码位、升序 */
interface SnapEnv {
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

function buildSnapEnv(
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
function snapEdgeL(edge: number, hitStart: number, env: SnapEnv): number {
  for (const cands of [env.sentStarts, env.clause, env.words]) {
    const snapped = snapInLeft(edge, hitStart, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}

function snapEdgeR(edge: number, hitEnd: number, env: SnapEnv): number {
  for (const cands of [env.sentEnds, env.clause, env.words]) {
    const snapped = snapInRight(edge, hitEnd, cands);
    if (snapped !== edge) return snapped;
  }
  return edge;
}

/** 单组：以组中点为中心前后均分取窗（组内多次挨着出现时窗内命中最多），两缘走三档吸附（v2.0 起单组也按词切） */
function singleWindow(chars: string[], group: HitGroup, lineChars: number, env: SnapEnv): string {
  const focus = Math.floor((group.a + group.b) / 2);
  let l = Math.max(0, focus - Math.floor(lineChars / 2));
  let r = Math.min(chars.length, l + lineChars);
  if (l > 0) l = snapEdgeL(l, group.a, env);
  if (r < chars.length) r = snapEdgeR(r, group.b, env);
  return `${l > 0 ? "…" : ""}${chars.slice(l, r).join("")}${r < chars.length ? "…" : ""}`;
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

/** 组窗：上下文配额两侧均摊；窗缘 clamp 到相邻被丢组边界——被丢组整段让给省略区间，N 计数才整段准确 */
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

/** 重叠窗连成片段（不印省略）；片段两缘再走三档吸附——省略位置即片段边缘，两缘都切得讲究 */
function fragmentsOf(groups: HitGroup[], kept: number[], wins: Array<[number, number]>, env: SnapEnv): Frag[] {
  const frags: Frag[] = [];
  kept.forEach((gi, rank) => {
    const [l, r] = wins[rank];
    const last = frags[frags.length - 1];
    if (last && l <= last.r) {
      last.r = Math.max(last.r, r);
      last.last = gi;
    } else frags.push({ l, r, first: gi, last: gi });
  });
  for (const f of frags) {
    if (f.l > 0) f.l = snapEdgeL(f.l, groups[f.first].a, env);
    if (f.r < env.len) f.r = snapEdgeR(f.r, groups[f.last].b, env);
  }
  return frags;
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
function omissionMark(chars: string[], sec: Section): string {
  if (sec.r - sec.l <= SHORT_CIRCUIT) return chars.slice(sec.l, sec.r).join("");
  return sec.n > 0 ? `…[+${sec.n} matches]…` : "…";
}

function sectionsText(chars: string[], secs: Section[]): string {
  return secs.map((sec) => (sec.frag ? chars.slice(sec.l, sec.r).join("") : omissionMark(chars, sec))).join("");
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
function headTruncated(chars: string[], lineChars: number): string {
  return `${chars.slice(0, lineChars).join("")}…`;
}

/** 多组：首尾必保 + 中间均匀采样；装不下按让位次序收缩，怎么缩都装不下退行首截。恒 ≤ lineChars 码位 */
function multiSection(chars: string[], groups: HitGroup[], lineChars: number, env: SnapEnv): string {
  const plan = planKept(groups, lineChars);
  for (;;) {
    const kept = [0, ...plan.middles, ...(plan.tail ? [groups.length - 1] : [])];
    const wins = groupWindows(groups, kept, plan.ctx, env);
    const secs = sectionsOf(groups, fragmentsOf(groups, kept, wins, env), env.len);
    if (sectionsLen(secs) <= lineChars) return sectionsText(chars, secs);
    if (!shrinkPlan(plan)) return headTruncated(chars, lineChars);
  }
}

/**
 * 命中行取窗（2026-10-10 v2.0 终态）。定位在行的小写形上找（同日对抗审查 P1）：命中判定
 * 大小写不敏感（tokenizer 对索引与查询两侧都 lowercase），定位必须同敏感度——否则行内
 * Install/INSTALL 这类真实出现形式会让聚焦失效，恰是本特性要消灭的场景。terms 恒为小写。
 * 算法：收齐所有查询词的所有出现位置 → 间隔 ≤ FOCUS_GAP 合并成组（组带命中次数）→
 * 单组以组中点居中取窗；多组首尾必保、中间均匀采样（配额定 K + 等分采样），被丢区间印
 * `…[+N matches]…`（N=被丢命中次数、按实长吃预算；被丢跨度 ≤16 直连不标）；片段两缘一律
 * 三档吸附（句子边界→子句标点→词首，行首/行尾无截断不吸附）。
 * 词在小写形里也找不到、或首组命中跨度连省略号都放不下（超巨词）⇒ 退回旧行为（行首截）。
 * 命中行恒 ≤ lineChars+2 码位。
 */
function hitLineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const chars = Array.from(raw);
  if (chars.length <= s.opts.lineChars) return raw;
  const cpOf = buildCpMap(raw);
  const groups = mergeGroups(collectSpans(raw.toLowerCase(), s.opts.terms, cpOf));
  // 超巨词：首组跨度连省略号都放不下（capGroups 语义保留：span + 2 > lineChars）⇒ 行首截
  if (groups.length === 0 || groups[0].b - groups[0].a + 2 > s.opts.lineChars) {
    return headTruncated(chars, s.opts.lineChars);
  }
  const env = buildSnapEnv(raw, cpOf, chars.length, s.opts.wordStarts);
  return groups.length === 1
    ? singleWindow(chars, groups[0], s.opts.lineChars, env)
    : multiSection(chars, groups, s.opts.lineChars, env);
}

function contextRow(s: FormatState, n: number): string | null {
  if (s.printed.has(n) || s.hitLines.has(n)) return null;
  return `${n}-${lineText(s, n)}`;
}

/** 一条命中的交付单元拆解：锚点（节变化时）+ 前文行 + 命中行 + 后文行（上下文行带行号供裁剪后回填） */
interface UnitParts {
  anchor: string | null;
  before: Array<{ n: number; row: string }>;
  hitLine: number;
  hitRow: string;
  after: Array<{ n: number; row: string }>;
}

function unitParts(s: FormatState, hit: SearchHit, lastAnchorDoc: string | null): UnitParts {
  const lastLine = s.index.lineStarts.length;
  const from = Math.max(1, hit.line - s.opts.context);
  const to = Math.min(lastLine, hit.line + s.opts.context);
  const anchor = s.index.anchorable.get(hit.docId);
  const parts: UnitParts = {
    anchor:
      anchor !== undefined && hit.docId !== lastAnchorDoc
        ? `${truncateHeading(anchor.title)} {${anchor.lineRange[0]}-${anchor.lineRange[1]}}`
        : null,
    before: [],
    hitLine: hit.line,
    hitRow: `${hit.line} ${hit.method}: ${hitLineText(s, hit.line)}`,
    after: [],
  };
  for (let n = from; n < hit.line; n++) {
    const row = contextRow(s, n);
    if (row !== null) parts.before.push({ n, row });
  }
  for (let n = hit.line + 1; n <= to; n++) {
    const row = contextRow(s, n);
    if (row !== null) parts.after.push({ n, row });
  }
  return parts;
}

export function formatHits(hits: SearchHit[], index: SearchIndex, opts: HitFormatOptions): FormattedHits {
  // hitLines 只收条数闸后的交付候选集（2026-09-26 审查返修）：此前用全量 hits，
  // 闸外命中会把自己的行从上下文里吞掉——limit=1 时相邻命中既不交付也不当 context 印。
  // 字节闸切掉的残余仍 suppression：交付集要等渲染才知道，属可接受的已知边界。
  const s: FormatState = {
    index,
    opts,
    hitLines: new Set(hits.slice(0, opts.maxHits).map((h) => h.line)),
    printed: new Set(),
  };
  const rowBytes = (row: string): number => Buffer.byteLength(row, "utf8") + 1;
  const out: string[] = [];
  let bytes = 0;
  let shown = 0;
  let lastAnchorDoc: string | null = null;
  let contextLines = 0;
  let contextTrimmed = false;

  for (const hit of hits.slice(0, opts.maxHits)) {
    const parts = unitParts(s, hit, lastAnchorDoc);
    const mandatory = (parts.anchor !== null ? rowBytes(parts.anchor) : 0) + rowBytes(parts.hitRow);
    // 命中行 + 锚点必须完整保住，装不下就到此为止（首单元除外——它们合计远小于闸，必然装得下）
    if (shown > 0 && bytes + mandatory > opts.maxBytes) break;
    // 上下文在剩余预算内按离命中行从近到远装（同距先前后后），等价于从外向内对称裁
    let budgetLeft = opts.maxBytes - bytes - mandatory;
    const candidates = [
      ...parts.before.map((r) => ({ ...r, side: 0, dist: hit.line - r.n })),
      ...parts.after.map((r) => ({ ...r, side: 1, dist: r.n - hit.line })),
    ].sort((a, b) => a.dist - b.dist || a.side - b.side);
    const keep = new Set<number>();
    for (const c of candidates) {
      const b = rowBytes(c.row);
      if (b > budgetLeft) {
        // 预算装不下而跳过（2026-10-06 台账 P2-9）：裁减信号由此上抛，不静默
        contextTrimmed = true;
        continue;
      }
      budgetLeft -= b;
      keep.add(c.n);
    }
    contextLines += keep.size;
    if (parts.anchor !== null) out.push(parts.anchor);
    for (const r of parts.before) if (keep.has(r.n)) out.push(r.row);
    out.push(parts.hitRow);
    for (const r of parts.after) if (keep.has(r.n)) out.push(r.row);
    bytes = opts.maxBytes - budgetLeft;
    shown++;
    // printed 只记真实印出的行（含命中行）：被预算裁掉的上下文不算印过，后面的命中还能拿它当上下文
    s.printed.add(hit.line);
    for (const n of keep) s.printed.add(n);
    lastAnchorDoc = hit.docId;
  }
  return {
    text: out.join("\n"),
    shownHits: shown,
    totalHits: hits.length,
    truncated: shown < hits.length,
    context: { requested: opts.context, lines: contextLines, trimmed: contextTrimmed },
  };
}
