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
 * "首单元至少保命中行+锚点"——两者合计 ≤ 2×每行码位上限，远小于闸，不会死锁。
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
   * 本层实际命中的词集（runSearch 回带：主层=切词去重，兜底层=fuzzy 扩展词）：
   * 命中行超长时以任一词的最早出现为中心取窗。词在行内无字面出现时退回行首截；上下文行不聚焦。
   */
  terms: readonly string[];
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

/**
 * 命中行的取窗（2026-10-10 真实反馈，方向 (a)）：行内定位任一命中词的最早出现位置
 * （码位对齐——词本就产自同一文本的切词，字面子串必然落在码位边界），以它为中心
 * 前后均分 `lineChars` 取窗；起点被截补前导 `…`、终点被截补尾随 `…`，命中点保证可见。
 * 词集来自 runSearch 回带的 terms（主层=切词、兜底层=fuzzy 扩展词，行内命中的就是它们），
 * 字面找不到、或行不超限时退回旧行为（行首截）作理论兜底。
 */
function hitLineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const chars = Array.from(raw);
  if (chars.length <= s.opts.lineChars) return raw;
  let focus = -1;
  for (const t of s.opts.terms) {
    if (t.length === 0) continue;
    const i = raw.indexOf(t);
    if (i >= 0) {
      const cp = Array.from(raw.slice(0, i)).length;
      if (focus < 0 || cp < focus) focus = cp;
    }
  }
  if (focus < 0) return `${takeChars(raw, s.opts.lineChars)}…`;
  const start = Math.max(0, focus - Math.floor(s.opts.lineChars / 2));
  const window = chars.slice(start, start + s.opts.lineChars).join("");
  return `${start > 0 ? "…" : ""}${window}${start + s.opts.lineChars < chars.length ? "…" : ""}`;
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
