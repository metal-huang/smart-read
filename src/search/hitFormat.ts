/**
 * 命中清单的 grep 式渲染编排与过闸（DESIGN M4 search §3，裁定 2 改判定形；取窗算法 2026-10-10 v2.0 终态）。
 * 聚焦取窗在 hitWindow.ts（组窗/采样/省略标记），切点三档吸附在 hitSnap.ts。
 *
 * 输出形态：
 * - 命中一行一条 `行号 方式: 原文`，原文超 `lineChars` 个码位时聚焦取窗：收齐本层命中词的全部
 *   出现位置（定位在行的小写形上做，与命中判定同敏感度），多组时**首尾必保、中间均匀采样**，
 *   被丢区间印 `…[+N matches]…`（N=被丢命中次数，按实际码位吃预算）；上下文行维持行首取；
 * - 所属节变化时印锚点行 `## 标题 {起-止}`（run-length 分组，grep 多文件同款惯例；
 *   尾注只留行号对——子节数/规模是大纲"要不要展开"的决策依据，search 场景无此决策）；
 * - 无章节归属的命中补一行区域标签（DESIGN 20261116）：落在 frontmatter 块内印 `[frontmatter]`，
 *   落在首个标题前、frontmatter 之外印 `[preamble]`；同区连续命中只印一次、区域切换再印。
 *   章节内命中沿用上面的锚点行，不印 `[section]`。标签是纯文本，不是定位凭据，不参与打分；
 * - 降级文档（chunk）的命中不印任何区域标签，只给命中行，不硬凑；
 * - `context=N` 时命中行前后各 N 行按 grep 惯例以 `行号-原文` 给出；
 *   本身就是命中的行与已印过的行不重复当上下文印。
 *
 * 双闸先到先停：条数（调用方已把 limit 与固定上限取过 min）+ 结果文本字节数
 * （`Buffer.byteLength` 精确算；响应包装其余开销由调用方预扣后传入）。按"一条命中及其
 * 上下文"为一个交付单元过闸，保证游标单调、锚点不孤悬。**首单元同样过闸**（2026-10-04
 * P4 修复：旧口径"首单元无条件交付"会被 `context=50` + 宽行顶穿 40 KB——最坏 101 行
 * ×200 码位×3 字节 ≈ 60 KB）：单元内**命中行与锚点必须完整保住**，前/后上下文行在剩余
 * 预算内按离命中行从近到远装（等价于从外向内对称裁，同距先前后后）；防死锁退化为
 * "首单元至少保命中行+锚点"——命中行恒 ≤ lineChars+2×EXPAND_SLACK 码位（v2.1 单组外扩上限；
 * v2.0 取窗下命中跨度本身占预算，
 * 候选按真预算实装、怎么缩都装不下退行首截），远小于闸，不会死锁。
 * 文本不印 section_id 与字符偏移（裁定 2 定案）。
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
  /**
   * frontmatter 块行区间（1-based，含围栏）——ParsedDoc 的内部字段透传：
   * 命中行无章节归属且行号落在该区间内 ⇒ 印 `[frontmatter]`；否则印 `[preamble]`。
   * 无 frontmatter 文档不传（undefined）⇒ 无归属命中恒 `[preamble]`。
   */
  frontmatterRange?: { startLine: number; endLine: number };
}

export interface FormattedHits {
  text: string;
  /** 实际印出的命中条数 */
  shownHits: number;
  /** 命中的总条数（未受闸影响的真实值，响应包装的 total_hits） */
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

/**
 * 命中的区域归属（DESIGN 20261116）：`frontmatter` / `preamble` 两类无章节归属的区域会印标签行；
 * `null` 表示命中属于某章节（由锚点行表达，或属于降级 chunk 桶，不印区域标签）。
 */
type Region = "frontmatter" | "preamble" | null;

/**
 * 命中行的区域归属。判据（DESIGN §五）：`lineOwner` 无该行 ⇒ 无章节归属。
 * PREAMBLE 桶（id = 空串）正是"无章节归属"的桶——frontmatter 与首标题前散行都在里面；
 * 降级 chunk 桶另行有 id，故 chunk 命中恒返回 null（本轮不做代码块/降级区域标签）。
 * 再看行号是否落在 frontmatter 区间，是则 frontmatter，否则 preamble。
 */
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

/** 在行的小写形上收齐全部词的全部出现（码位区间，升序）；定位与命中判定同敏感度（对抗审查 P1） */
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
 * 命中行取窗（2026-10-10 v2.0 终态；2026-10-11 v2.1 切口规则统一改判）。定位在行的小写形上找（同日对抗审查 P1）：命中判定
 * 大小写不敏感（tokenizer 对索引与查询两侧都 lowercase），定位必须同敏感度——否则行内
 * Install/INSTALL 这类真实出现形式会让聚焦失效，恰是本特性要消灭的场景。terms 恒为小写。
 * 算法：收齐所有查询词的所有出现位置 → 间隔 ≤ FOCUS_GAP 合并成组（组带命中次数）→
 * 单组以组中点居中取窗；多组首尾必保、中间均匀采样（配额定 K + 等分采样），被丢区间印
 * `…[+N matches]…`（N=被丢命中次数、按实长吃预算；被丢跨度 ≤16 直连不标）；片段两缘一律
 * 走统一切口流程（v2.1 改判：不再豁免多组）——三档吸附先向外（半径 ≤EXPAND_SLACK/侧）
 * 后向内（不设半径），三档全落空且切点落拉丁词内部时词完整性外扩/内缩保词（左右对称）。
 * 词在小写形里也找不到、或首组命中跨度连省略号都放不下（超巨词）⇒ 退回旧行为（行首截）。
 * 命中行恒 ≤ lineChars+2×EXPAND_SLACK 码位（v2.1 软起点：外扩可越过 lineChars，
 * 多组扩后总账 ≤330 直接交付、超 330 才进让位链）。
 */
function hitLineText(s: FormatState, n: number): string {
  const raw = sliceLines(s.index.source, s.index.lineStarts, n, n);
  const text = buildCpText(raw);
  if (text.len <= s.opts.lineChars) return raw;
  const groups = mergeGroups(collectSpans(raw.toLowerCase(), s.opts.terms, text));
  // 超巨词：首组跨度连省略号都放不下（capGroups 语义保留：span + 2 > lineChars）⇒ 行首截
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

/** 一条命中的交付单元拆解：锚点/区域标签（变化时）+ 前文行 + 命中行 + 后文行（上下文行带行号供裁剪后回填） */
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
  // 区域 run-length 状态：跟上一条已交付命中的区域（章节命中为 null，会把状态重置，使随后的散行命中重印标签）
  let lastRegion: Region = null;
  let contextLines = 0;
  let contextTrimmed = false;

  for (const hit of hits.slice(0, opts.maxHits)) {
    const parts = unitParts(s, hit, lastAnchorDoc, lastRegion);
    const mandatory =
      (parts.anchor !== null ? rowBytes(parts.anchor) : 0) +
      (parts.regionLabel !== null ? rowBytes(parts.regionLabel) : 0) +
      rowBytes(parts.hitRow);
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
    if (parts.regionLabel !== null) out.push(parts.regionLabel);
    for (const r of parts.before) if (keep.has(r.n)) out.push(r.row);
    out.push(parts.hitRow);
    for (const r of parts.after) if (keep.has(r.n)) out.push(r.row);
    bytes = opts.maxBytes - budgetLeft;
    shown++;
    // printed 只记真实印出的行（含命中行）：被预算裁掉的上下文不算印过，后面的命中还能拿它当上下文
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
