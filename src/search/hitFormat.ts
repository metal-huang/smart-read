/**
 * 命中清单的 grep 式渲染（DESIGN M4 search §3，裁定 2 改判定形）。
 *
 * 输出形态：
 * - 命中一行一条 `行号 方式: 原文`，原文超 `lineChars` 个码位截断加 `…`；
 * - 所属节变化时印锚点行 `## 标题 {起-止}`（run-length 分组，grep 多文件同款惯例；
 *   尾注只留行号对——子节数/规模是大纲"要不要展开"的决策依据，search 场景无此决策）；
 * - 降级文档（chunk）与首标题前的散行没有锚点可印，只给命中行，不硬凑；
 * - `context=N` 时命中行前后各 N 行按 grep 惯例以 `行号-原文` 给出；
 *   本身就是命中的行与已印过的行不重复当上下文印。
 *
 * 双闸先到先停：条数（调用方已把 limit 与固定上限取过 min）+ 结果文本字节数
 * （`Buffer.byteLength` 精确算；信封其余开销由调用方预扣后传入）。按"一条命中及其
 * 上下文"为一个交付单元过闸，保证游标单调、锚点不孤悬（首单元无条件交付，与
 * paginateOutline 同一防死锁立场）。文本不印 section_id 与字符偏移（裁定 2 定案）。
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
}

export interface FormattedHits {
  text: string;
  /** 实际印出的命中条数 */
  shownHits: number;
  /** 命中的总条数（未受闸影响的真实值，信封的 total_hits） */
  totalHits: number;
  /** shownHits < totalHits 即真（条数闸或字节闸先到） */
  truncated: boolean;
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

function contextRow(s: FormatState, n: number): string | null {
  if (s.printed.has(n) || s.hitLines.has(n)) return null;
  return `${n}-${lineText(s, n)}`;
}

/** 一条命中的完整交付单元：锚点（节变化时）+ 前文 + 命中行 + 后文 */
function unitLines(s: FormatState, hit: SearchHit, lastAnchorDoc: string | null): string[] {
  const lastLine = s.index.lineStarts.length;
  const from = Math.max(1, hit.line - s.opts.context);
  const to = Math.min(lastLine, hit.line + s.opts.context);
  const unit: string[] = [];
  const anchor = s.index.anchorable.get(hit.docId);
  if (anchor !== undefined && hit.docId !== lastAnchorDoc) {
    unit.push(`${truncateHeading(anchor.title)} {${anchor.lineRange[0]}-${anchor.lineRange[1]}}`);
  }
  for (let n = from; n < hit.line; n++) {
    const row = contextRow(s, n);
    if (row !== null) unit.push(row);
  }
  unit.push(`${hit.line} ${hit.method}: ${lineText(s, hit.line)}`);
  for (let n = hit.line + 1; n <= to; n++) {
    const row = contextRow(s, n);
    if (row !== null) unit.push(row);
  }
  return unit;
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
  const out: string[] = [];
  let bytes = 0;
  let shown = 0;
  let lastAnchorDoc: string | null = null;

  for (const hit of hits.slice(0, opts.maxHits)) {
    const unit = unitLines(s, hit, lastAnchorDoc);
    const unitBytes = unit.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
    if (shown > 0 && bytes + unitBytes > opts.maxBytes) break;
    out.push(...unit);
    bytes += unitBytes;
    shown++;
    const lastLine = index.lineStarts.length;
    for (let n = Math.max(1, hit.line - opts.context); n <= Math.min(lastLine, hit.line + opts.context); n++) {
      s.printed.add(n);
    }
    lastAnchorDoc = hit.docId;
  }
  return { text: out.join("\n"), shownHits: shown, totalHits: hits.length, truncated: shown < hits.length };
}
