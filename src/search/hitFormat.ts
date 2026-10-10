/**
 * 命中清单的 grep 式渲染（DESIGN M4 search §3，裁定 2 改判定形）。
 *
 * 输出形态：
 * - 命中一行一条 `行号 方式: 原文`，原文超 `lineChars` 个码位截断加 `…`；
 *   命中行超长时窗口聚焦到查询词的首次出现处（2026-10-10 真实反馈：固定行首截会把
 *   长行末尾的命中点藏进省略号，Agent 命中了还得再 section 复核一趟），上下文行维持行首取；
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
 * "首单元至少保命中行+锚点"——命中行恒 ≤ lineChars+2 码位（多片段路径命中跨度本身
 * 也占预算，放不下的组整组让位，第二审查轮 P1 修复），远小于闸，不会死锁。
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
   * 多片段取窗的省略切点只落词边界，可插拔分词器定界（默认 ICU，可配 jieba）——
   * 用户裁定：中文两字词不许切半，不凭感觉按字切。缺省时切点不吸附（命中词仍完整）。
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

/** 相邻出现间隔 ≤ FOCUS_GAP 合并成组（组内连续展示，不省略） */
function mergeGroups(spans: Array<[number, number]>): Array<[number, number]> {
  const groups: Array<[number, number]> = [];
  for (const [a, b] of spans) {
    const last = groups[groups.length - 1];
    if (last && a - last[1] <= FOCUS_GAP) last[1] = Math.max(last[1], b);
    else groups.push([a, b]);
  }
  return groups;
}

/** 单组：以组中点为中心前后均分取窗（首版单命中行为不变；宽组居中让尽量多命中点可见） */
function singleWindow(chars: string[], group: [number, number], lineChars: number): string {
  const focus = Math.floor((group[0] + group[1]) / 2);
  const start = Math.max(0, focus - Math.floor(lineChars / 2));
  const window = chars.slice(start, start + lineChars).join("");
  return `${start > 0 ? "…" : ""}${window}${start + lineChars < chars.length ? "…" : ""}`;
}

/**
 * 命中跨度本身也占预算（第二审查轮 P1）：Σ组跨度 + 省略号预留超限时按文档顺序整组让位
 * （丢词不切词，确定性优先）；组内嵌套/重叠出现已并组，让位只发生在组间。
 * 预留取 kept+2 是保守近似（实际省略号 ≤ kept+1），只紧不松。
 */
function capGroups(groups: Array<[number, number]>, lineChars: number): Array<[number, number]> {
  const kept: Array<[number, number]> = [];
  let sum = 0;
  for (const g of groups) {
    if (sum + (g[1] - g[0]) + kept.length + 2 > lineChars) break;
    kept.push(g);
    sum += g[1] - g[0];
  }
  return kept;
}

/** 左缘向内吸附到词首（不越过命中起点 a）；l 本就在词首/无界可吸时原样 */
function snapLeft(l: number, a: number, bcp: number[]): number {
  for (const x of bcp) {
    if (x >= a) break;
    if (x > l) return x;
  }
  return l;
}

/** 右缘向内吸附到词首（不小于命中终点 b）；r 本身是词首则原样 */
function snapRight(r: number, b: number, bcp: number[]): number {
  let best = -1;
  for (const x of bcp) {
    if (x === r) return r;
    if (x > r) break;
    if (x >= b) best = x;
  }
  return best >= 0 ? best : r;
}

/** 窗口边缘向内吸附到词首（可插拔分词器定界，中文两字词不切半）；行首/行尾无截断不吸附，否则行尾命中词会被吸出窗外 */
function snapWindow(
  win: [number, number],
  a: number,
  b: number,
  env: { bcp: number[] | null; lineLen: number },
): [number, number] {
  if (!env.bcp) return win;
  const [l, r] = win;
  return [l > 0 ? snapLeft(l, a, env.bcp) : l, r < env.lineLen ? snapRight(r, b, env.bcp) : r];
}

/** 重叠窗口连成一段（不印省略号） */
function mergeWindows(wins: Array<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [l, r] of wins) {
    const last = merged[merged.length - 1];
    if (last && l <= last[1]) last[1] = Math.max(last[1], r);
    else merged.push([l, r]);
  }
  return merged;
}

/** 多组：上下文预算均分（预留省略号＝组间至多 1 个 + 首尾各至多 1 个），片段全展示、间歇省略 */
function multiWindow(
  chars: string[],
  groups: Array<[number, number]>,
  lineChars: number,
  bcp: number[] | null,
): string {
  const hitChars = groups.reduce((sum, g) => sum + (g[1] - g[0]), 0);
  const ctx = Math.max(0, Math.floor((lineChars - hitChars - (groups.length + 1)) / (groups.length * 2)));
  const env = { bcp, lineLen: chars.length };
  const wins = groups.map(([a, b]) => snapWindow([Math.max(0, a - ctx), Math.min(chars.length, b + ctx)], a, b, env));
  const merged = mergeWindows(wins);
  const parts: string[] = [];
  if (merged[0][0] > 0) parts.push("…");
  merged.forEach(([l, r], i) => {
    if (i > 0) parts.push("…");
    parts.push(chars.slice(l, r).join(""));
  });
  if (merged[merged.length - 1][1] < chars.length) parts.push("…");
  return parts.join("");
}

/**
 * 命中行取窗（2026-10-10 二次反馈改判：多词命中全展示、间歇省略，首版只认最早一处）。
 * 定位在行的小写形上找（同日对抗审查 P1）：命中判定大小写不敏感（tokenizer 对索引与
 * 查询两侧都 lowercase），定位必须同敏感度——否则行内 Install/INSTALL 这类真实出现
 * 形式会让聚焦失效，恰是本特性要消灭的场景。terms 恒为小写（查询侧 lowercase、fuzzy 词表 lowercase）。
 * 算法：收齐所有查询词的所有出现位置 → 间隔 ≤ FOCUS_GAP 合并成组 → 多组时上下文
 * 预算均分（预留省略号），窗口边缘向内吸附到词边界（`opts.wordStarts`，可插拔分词器
 * 定界——用户裁定：中文两字词不许切半，不得凭感觉按字切）；相邻窗口重叠则连成一段。
 * 单组退化为以组中点为中心的连续 200 码位窗（单命中时即首版行为）。
 * 词在小写形里也找不到、或多组时连第一组的命中跨度都放不下（超巨词）⇒ 退回旧行为（行首截）。
 * 命中行恒 ≤ lineChars+2 码位（多片段路径命中跨度本身占预算，capGroups 整组让位）。
 */
function hitLineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const chars = Array.from(raw);
  if (chars.length <= s.opts.lineChars) return raw;
  const cpOf = buildCpMap(raw);
  const groups = mergeGroups(collectSpans(raw.toLowerCase(), s.opts.terms, cpOf));
  if (groups.length === 0) return `${takeChars(raw, s.opts.lineChars)}…`;
  if (groups.length === 1) return singleWindow(chars, groups[0], s.opts.lineChars);
  // 命中跨度也占预算：放不下的组整组让位；第一组都放不下（超巨词）退回行首截（第二审查轮 P1）
  const kept = capGroups(groups, s.opts.lineChars);
  if (kept.length === 0) return `${takeChars(raw, s.opts.lineChars)}…`;
  const rawStarts = s.opts.wordStarts?.(raw);
  const bcp = rawStarts ? [...rawStarts].map((i) => cpOf.get(i) ?? 0).sort((a, b) => a - b) : null;
  return multiWindow(chars, kept, s.opts.lineChars, bcp);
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
