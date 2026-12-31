/**
 * 命中清单的 grep 式渲染编排与预算过闸。
 * 聚焦取窗在 hitWindow.ts，切点三档吸附在 hitSnap.ts。
 *
 * 输出形态：
 * - 命中行：`行号 方式: 原文`，超 `lineChars` 码位时围绕命中词聚焦取窗；上下文行保持行首截断；
 * - 所属节变化时印锚点行 `## 标题 {起-止}`；无章节归属时按区切换印 `[frontmatter]` / `[preamble]`；
 *   降级 chunk 桶不印区域标签；
 * - `context=N` 时前后各 N 行按 `行号-原文` 输出，已印行与命中行不重复作为上下文输出。
 *
 * 双闸先到先停：条数闸 + 字节闸（以一条命中及其上下文为交付单元）。
 * 首单元同样过闸：命中行与锚点必须完整保住，上下文在剩余预算内按离命中行从近到远对称装入。
 */
import { sliceLines } from "../util/text/sliceLines.js";
import { truncateHeading } from "../util/text/truncateHeading.js";
import type { SearchHit } from "./searchIndex.js";
import { PREAMBLE_DOC_ID } from "./searchIndex.js";
import type { SearchIndex } from "../types.js";
import { takeChars, cpLength } from "../util/text/codePoints.js";
import { buildCpText, type CpText } from "./text.js";
import { buildSnapEnv } from "./hitSnap.js";
import { mergeGroups, singleWindow, multiSection, headTruncated } from "./hitWindow.js";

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
   * 本层实际命中的词集（恒为小写）：命中行超长时用于定位并聚焦取窗；
   * 找不到出现位置时退回行首截断；上下文行不聚焦。
   */
  terms: readonly string[];
  /**
   * 词边界函数（返回行的 UTF-16 词起点集合）：供切点三档吸附的词首兜底使用，避免切半中文词。
   */
  wordStarts?: (text: string) => Set<number>;
  /**
   * frontmatter 块行区间（1-based，含围栏）：无章节归属的命中落在此区间印 `[frontmatter]`，否则 `[preamble]`。
   */
  frontmatterRange?: { startLine: number; endLine: number };
}

export interface FormattedHits {
  text: string;
  /** 实际印出的命中条数 */
  shownHits: number;
  /** 命中的总条数（未受闸影响的真实值） */
  totalHits: number;
  /** shownHits < totalHits 时为 true */
  truncated: boolean;
  /**
   * context 交付统计：`requested` 为钳制后的请求值，`lines` 为实际印出上下文行数，
   * `trimmed` 表示有候选上下文行因字节预算未装下而被裁。
   */
  context: { requested: number; lines: number; trimmed: boolean };
}

/** 一次渲染的共享状态（跨命中去重与锚点 run-length） */
interface FormatState {
  index: SearchIndex;
  opts: HitFormatOptions;
  hitLines: Set<number>;
  printed: Set<number>;
}

/** 命中的区域归属：`frontmatter` / `preamble` 印标签行；`null` 表示归属章节或降级 chunk */
type Region = "frontmatter" | "preamble" | null;

/** 判定命中行的无章节区域归属（仅 PREAMBLE 桶参与，降级 chunk 恒返回 null） */
function regionOf(s: FormatState, hit: SearchHit): Region {
  if (hit.docId !== PREAMBLE_DOC_ID) return null;
  const fm = s.opts.frontmatterRange;
  return fm !== undefined && hit.line >= fm.startLine && hit.line <= fm.endLine ? "frontmatter" : "preamble";
}

function lineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const clipped = takeChars(raw, s.opts.lineChars);
  return cpLength(raw) > s.opts.lineChars ? `${clipped}…` : clipped;
}

/** 在行的小写形上收齐全部词的全部出现（码位区间，升序） */
function collectSpans(lower: string, terms: readonly string[], text: CpText): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const t of terms) {
    if (t.length === 0) continue;
    const w = cpLength(t);
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) {
      const start = text.cpAt(i);
      if (start !== undefined) spans.push([start, start + w]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/**
 * 命中行聚焦取窗：在行的小写形上收集命中词区间 → 合并近邻组 → 单组居中或双/多组采样取窗，
 * 切点经三档吸附与词完整性保护；词未找到或首组跨度超预算时退回行首截断。
 */
function hitLineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const text = buildCpText(raw);
  if (text.len <= s.opts.lineChars) return raw;
  const groups = mergeGroups(collectSpans(raw.toLowerCase(), s.opts.terms, text));
  // 超长词首组连省略号都放不下时退回行首截断
  if (groups.length === 0 || groups[0].b - groups[0].a + 2 > s.opts.lineChars) {
    return headTruncated(text, s.opts.lineChars);
  }
  const env = buildSnapEnv(text, s.opts.wordStarts);
  const result =
    groups.length === 1
      ? singleWindow(text, groups[0], s.opts.lineChars, env)
      : multiSection(text, groups, s.opts.lineChars, env);
  return result;
}

function contextRow(s: FormatState, n: number): string | null {
  if (s.printed.has(n) || s.hitLines.has(n)) return null;
  return `${n}-${lineText(s, n)}`;
}

/** 一条命中的交付单元拆解：锚点/区域标签（变化时）+ 前文行 + 命中行 + 后文行 */
interface UnitParts {
  anchor: string | null;
  /** 本命中要印的区域标签行（仅无章节归属且区域切换时非 null） */
  regionLabel: string | null;
  /** 本命中的区域归属，供调用方更新 run-length 状态（章节命中为 null，会重置状态） */
  regionKey: Region;
  before: Array<{ n: number; row: string }>;
  hitLine: number;
  hitRow: string;
  after: Array<{ n: number; row: string }>;
}

function unitParts(s: FormatState, hit: SearchHit, lastAnchorDoc: string | null, lastRegion: Region): UnitParts {
  const lastLine = s.index.lineStarts.length;
  const from = Math.max(1, hit.line - s.opts.context);
  const to = Math.min(lastLine, hit.line + s.opts.context);
  const anchor = s.index.anchorable.get(hit.docId);
  const regionKey = regionOf(s, hit);
  const parts: UnitParts = {
    anchor:
      anchor !== undefined && hit.docId !== lastAnchorDoc
        ? `${truncateHeading(anchor.title)} {${anchor.lineRange[0]}-${anchor.lineRange[1]}}`
        : null,
    regionLabel:
      regionKey !== null && regionKey !== lastRegion
        ? regionKey === "frontmatter"
          ? "[frontmatter]"
          : "[preamble]"
        : null,
    regionKey,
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
  // hitLines 只收条数闸内的候选集，避免闸外命中把相邻行从上下文中吞掉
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
  // 区域 run-length 状态：章节命中时重置为 null，使后续散行命中重新印区域标签
  let lastRegion: Region = null;
  let contextLines = 0;
  let contextTrimmed = false;

  for (const hit of hits.slice(0, opts.maxHits)) {
    const parts = unitParts(s, hit, lastAnchorDoc, lastRegion);
    const mandatory =
      (parts.anchor !== null ? rowBytes(parts.anchor) : 0) +
      (parts.regionLabel !== null ? rowBytes(parts.regionLabel) : 0) +
      rowBytes(parts.hitRow);
    // 命中行与锚点必须完整保住，装不下即停止（首单元除外）
    if (shown > 0 && bytes + mandatory > opts.maxBytes) break;
    // 上下文在剩余预算内按离命中行从近到远对称装入（同距先前后后）
    let budgetLeft = opts.maxBytes - bytes - mandatory;
    const candidates = [
      ...parts.before.map((r) => ({ ...r, side: 0, dist: hit.line - r.n })),
      ...parts.after.map((r) => ({ ...r, side: 1, dist: r.n - hit.line })),
    ].sort((a, b) => a.dist - b.dist || a.side - b.side);
    const keep = new Set<number>();
    for (const c of candidates) {
      const b = rowBytes(c.row);
      if (b > budgetLeft) {
        contextTrimmed = true;
        continue;
      }
      budgetLeft -= b;
      keep.add(c.n);
    }
    contextLines += keep.size;
    if (parts.anchor !== null) out.push(parts.anchor);
    if (parts.regionLabel !== null) out.push(parts.regionLabel);
    for (const r of parts.before) if (keep.has(r.n)) out.push(r.row);
    out.push(parts.hitRow);
    for (const r of parts.after) if (keep.has(r.n)) out.push(r.row);
    bytes = opts.maxBytes - budgetLeft;
    shown++;
    // printed 只记实际印出的行；被预算裁掉的上下文不算印过，可供后续命中继续使用
    s.printed.add(hit.line);
    for (const n of keep) s.printed.add(n);
    lastAnchorDoc = hit.docId;
    lastRegion = parts.regionKey;
  }
  return {
    text: out.join("\n"),
    shownHits: shown,
    totalHits: hits.length,
    truncated: shown < hits.length,
    context: { requested: opts.context, lines: contextLines, trimmed: contextTrimmed },
  };
}
