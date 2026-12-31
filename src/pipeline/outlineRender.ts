/**
 * 大纲呈现与翻页：先折叠后截窗。
 * 管线为两段：`render(评分, 标题树) → 呈现序列` → `paginate(序列, 双闸, 起始行)`。
 * 呈现序列为文档序前序遍历的扁平条目列表，层级由 `level` 显式表达，使各翻页窗口拼接即完整呈现序列。
 * 对外载体为 Markdown 目录行（`outlineLine`）；截窗按字节与物理行数双闸先到先停，
 * 游标 `outline_from_line` 为 1-based 源文件行号。折叠只改默认呈现、不移除访问路径。
 */
import { CONFIG } from "../config.js";
import { truncateHeading, truncMark } from "../util/text/truncateHeading.js";
import type { IndexedNode, OutlineEntry, Presentation, RenderedOutline, StructureScore } from "../types.js";

export type { OutlineEntry, RenderedOutline } from "../types.js";

/** 本窗交付内容 */
export interface OutlineWindow {
  entries: OutlineEntry[];
  truncated: boolean;
  /** 下一窗第一条的起始行（源文件行号，1-based）；null = 已到序列末尾 */
  next_outline_from_line: number | null;
  /** 尚未交付的剩余条目数 */
  remaining_entries: number;
}

/** 双闸预算。字节闸由调用方从主闸扣掉响应包装开销后传入 */
export interface OutlineLimits {
  maxBytes: number;
  maxLines: number;
}

/**
 * section 响应 children 数组的 wire 条目形状；outline 用同一形状试算折叠例外。
 * 不包含内部 `section_id`，字段集与 `readSection` 实际序列化出网的内容一致。
 */
export interface SectionChildWire {
  line: number;
  title: string;
  size_bytes: number;
  omitted: boolean;
}

export interface SectionChildrenWindow<T extends SectionChildWire = SectionChildWire> {
  children: T[];
  total: number;
  truncated: boolean;
  /** 试算时先撞的闸；同一条 child 使字节与码元同时越线时标 `both` */
  limitedBy: "count" | "bytes" | "codepoints" | "both" | null;
}

/**
 * section 与 outline 共用的直接子节多闸：
 * 按文档序逐条试加，条数、UTF-8 字节或 Unicode 码点先超即停。
 * 试算恒把 omitted 置 false（不短于 true 的 JSON 形态），实际交付仍保留调用方传入的真值。
 */
export function capSectionChildren<T extends SectionChildWire>(children: readonly T[]): SectionChildrenWindow<T> {
  const delivered: T[] = [];
  const measured: SectionChildWire[] = [];
  let limitedBy: SectionChildrenWindow<T>["limitedBy"] = null;
  for (const child of children) {
    if (delivered.length >= CONFIG.sectionChildrenMaxCount) {
      limitedBy = "count";
      break;
    }
    const conservative = { ...child, omitted: false };
    const trial = [...measured, conservative];
    const serialized = JSON.stringify(trial);
    const bytesOver = Buffer.byteLength(serialized, "utf8") > CONFIG.sectionChildrenMaxBytes;
    const codepointsOver = Array.from(serialized).length > CONFIG.sectionChildrenMaxCodepoints;
    if (bytesOver || codepointsOver) {
      limitedBy = bytesOver && codepointsOver ? "both" : bytesOver ? "bytes" : "codepoints";
      break;
    }
    delivered.push(child);
    measured.push(conservative);
  }
  return {
    children: delivered,
    total: children.length,
    truncated: delivered.length < children.length,
    limitedBy,
  };
}

function toEntry(node: IndexedNode, tags: readonly string[]): OutlineEntry {
  return {
    // 内部保留 id 供 tags 键与内部对账；不进 wire
    section_id: node.id,
    title: node.title,
    level: node.level,
    line_range: node.lineRange,
    size_bytes: node.sizeBytes,
    summary_preview: node.preview,
    preview_line: node.previewLine,
    children_count: node.children.length,
    // 同名节显示序号（缺省 1 = 不印后缀）
    title_ordinal: node.meta.titleOrdinal ?? 1,
    tags: [...tags],
  };
}

/**
 * 折叠线：目录条目数超过阈值时先给浅层骨架；降级段落组不折叠。
 * @returns 保留层数（嵌套深度，根为 1）；null = 不折叠
 */
function foldLine(_score: StructureScore | undefined, totalEntries: number, degraded: boolean): number | null {
  if (degraded) return null; // 降级模式本就是平铺段落组，折无可折
  const huge = totalEntries > CONFIG.outlineSkeletonEntryThreshold;
  return huge ? CONFIG.outlineFoldKeepLevels : null;
}

/** 与 section 出网条目完全同形的保守试算（omitted=false），供折叠例外复用同一多闸 */
function childrenWouldTruncate(node: IndexedNode): boolean {
  const children = node.children.map((child) => ({
    line: child.lineRange[0],
    title: truncateHeading(child.title, CONFIG.sectionMetaTitleChars),
    size_bytes: child.sizeBytes,
    omitted: false,
  }));
  return capSectionChildren(children).truncated;
}

/**
 * 文档序前序遍历的扁平序列。超过折叠线的子树默认不呈现，但任一会在 section 截短直接子节的父节，
 * 其全部直接子节例外进入序列；每个后代父节独立再判，不整棵展开。不可见父节也继续遍历，避免更深层超宽节失联。
 */
function flatten(roots: IndexedNode[], keepLevels: number | null, tags: ReadonlyMap<string, string[]>): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const walk = (nodes: IndexedNode[], depth: number, forcedByParent: boolean): void => {
    for (const node of nodes) {
      const visible = keepLevels === null || depth <= keepLevels || forcedByParent;
      if (visible) out.push(toEntry(node, tags.get(node.id) ?? []));
      walk(node.children, depth + 1, keepLevels !== null && childrenWouldTruncate(node));
    }
  };
  walk(roots, 1, false);
  return out;
}

/**
 * 折叠 + 档位 + 正文首行开关，产出呈现序列。
 * @param totalBytes 全文 UTF-8 字节数，用于判断导航开销是否超过阈值
 * @param present.degraded 降级模式的段落组列表本身为平铺形态
 * @param present.firstLineInToc 是否追加叶子节正文首行
 * @param present.firstLineChars 首行截断长度（必传，用于 compact 满配成本判据与渲染截断）
 * @param tagsBySection 各节 tags（节 id → 词表）；缺省时视为空表
 */
export function renderOutline(
  roots: IndexedNode[],
  score: StructureScore | undefined,
  totalBytes: number,
  present: { degraded: boolean; firstLineInToc: boolean; firstLineChars: number },
  tagsBySection?: ReadonlyMap<string, string[]>,
): RenderedOutline {
  const { degraded, firstLineInToc: firstLineOn, firstLineChars } = present;
  const totalEntries = countNodes(roots);
  const keepLevels = foldLine(score, totalEntries, degraded);
  const full = flatten(roots, keepLevels, tagsBySection ?? new Map());
  const folded = keepLevels !== null && full.length < totalEntries;
  // compact 档由满配导航成本触发（仅当首行开关开启时可达），避免降档后成本变低自我豁免
  const fullCost = full.reduce(
    (sum, e) => sum + Buffer.byteLength(outlineBlock(e, firstLineChars).join("\n"), "utf8"),
    0,
  );
  const compact =
    firstLineOn && !degraded && !folded && totalBytes > 0 && fullCost > totalBytes * CONFIG.outlineCompactOverheadRatio;
  const form: Presentation["form"] = degraded || folded ? "flattened" : compact ? "compact" : "tree";
  const entries = full.map((e) => ({
    ...e,
    // 只有叶子节追加首行（父节首行往往是首个子标题）；compact 档将其收起
    summary_preview: firstLineOn && !compact && e.children_count === 0 ? e.summary_preview : "",
  }));

  return {
    entries,
    totalEntries,
    presentation: {
      form,
      folded_below_level: folded ? keepLevels : null,
      encoding: "markdown",
    },
  };
}

/**
 * 同名节显示序号：同一父节下同一标题文本的第 2 个起在显示标题后印 ` (n)`；第 1 个不印。
 * 序号仅属于印刷层，不改变 `title` 与内部 `section_id`，剥除逻辑由同文件的 `stripPrintedOrdinal` 保持同源。
 */
export function ordinalSuffix(ordinal: number): string {
  return ordinal >= 2 ? ` (${ordinal})` : "";
}

/** 自印序号段的形态：` (2)`、` (30)`——空白 + 圆括号 + 纯数字 */
const ORDINAL_HEAD = " (";
const ORDINAL_TAIL = ")";

/**
 * 剥掉标题末尾的自印序号（只认 ≥2 的序号，第 1 个从不印后缀）；
 * `ordinal` 回带剥下的数字供调用方按出现次序消歧，未命中时原文不动并返回 null。
 */
export function stripPrintedOrdinal(raw: string): { text: string; ordinal: number | null } {
  if (!raw.endsWith(ORDINAL_TAIL)) return { text: raw, ordinal: null };
  const head = raw.lastIndexOf(ORDINAL_HEAD);
  if (head === -1) return { text: raw, ordinal: null };
  const digits = raw.slice(head + ORDINAL_HEAD.length, raw.length - ORDINAL_TAIL.length);
  if (digits.length === 0) return { text: raw, ordinal: null };
  for (const c of digits) {
    if (c < "0" || c > "9") return { text: raw, ordinal: null };
  }
  const ordinal = Number(digits);
  if (ordinal < 2) return { text: raw, ordinal: null };
  const text = raw.slice(0, head);
  return text.trim() === "" ? { text: raw, ordinal: null } : { text, ordinal };
}

/** 按码位取前 n 个字符（避免按 UTF-16 码元切半代理对） */
function takeChars(text: string, n: number): string {
  const chars = Array.from(text);
  return chars.length > n ? chars.slice(0, n).join("") : text;
}

/** 大纲行闸值的截断标记 */
export const LINE_TRUNC_MARK = truncMark(CONFIG.outlineLineMaxChars);

const TRUNC_MARK_HEAD = "...(over ";
const TRUNC_MARK_TAIL = " code points; truncated)";

/**
 * 摘掉同族截断标记尾巴（任意闸值）：`...(over N code points; truncated)`，N 必须全数字，
 * 对不上时原样返回（不改动真标题文本）。
 */
export function stripTruncMark(raw: string): string {
  if (!raw.endsWith(TRUNC_MARK_TAIL)) return raw;
  const head = raw.lastIndexOf(TRUNC_MARK_HEAD);
  if (head === -1) return raw;
  const digits = raw.slice(head + TRUNC_MARK_HEAD.length, raw.length - TRUNC_MARK_TAIL.length);
  if (digits.length === 0) return raw;
  for (const c of digits) {
    if (c < "0" || c > "9") return raw;
  }
  return raw.slice(0, head);
}

/**
 * 大纲行的对外载体：`标题原文[ (n)] {起-止 子节数 UTF-8字节数}[ [tags]]`。
 * 标题原文保留源文件井号（setext 标题不补井号）；超 `outlineLineMaxChars` 时截断标题并保留完整尾注。
 */
export function outlineLine(entry: OutlineEntry): string {
  const [start, end] = entry.line_range;
  const tags = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
  const note = ` {${start}-${end} ${entry.children_count} ${entry.size_bytes}}${tags}`;
  // 同名节显示序号（第 2 个起印在标题后、尾注前）
  return truncateHeading(entry.title) + ordinalSuffix(entry.title_ordinal) + note;
}

/** 开关打开时追加的那一行：`- 正文首行前 N 字… {那句话自己的行号}` */
function firstLineRow(entry: OutlineEntry, maxChars: number): string {
  const text = takeChars(entry.summary_preview, maxChars);
  const clipped = Array.from(entry.summary_preview).length > maxChars ? `${text}…` : text;
  return `- ${clipped} {${entry.preview_line}}`;
}

/** 一个条目渲染出的物理行：标题行；开态且有正文首行时多出一行 */
function outlineBlock(entry: OutlineEntry, maxChars: number): string[] {
  const line = outlineLine(entry);
  return entry.summary_preview.length > 0 ? [line, firstLineRow(entry, maxChars)] : [line];
}

/** 本窗的目录文本（文档序；开关关时一行一条，开态下叶子节占两行） */
export function renderOutlineLines(entries: OutlineEntry[], firstLineChars: number): string {
  return entries.flatMap((e) => outlineBlock(e, firstLineChars)).join("\n");
}

/** 一条目录块的精确 UTF-8 字节数与物理行数（每行多算 1 个换行字节，整窗保守多算 1 字节） */
function blockFootprint(entry: OutlineEntry, firstLineChars: number): { bytes: number; lines: number } {
  const block = outlineBlock(entry, firstLineChars);
  return {
    bytes: block.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0),
    lines: block.length,
  };
}

/**
 * 序列上的确定性滑动窗口，字节与物理行数双闸先到先停。
 * @param fromLine 1-based 源文件行号：从起始行 ≥ 它的第一条开始给，缺省即从头给。
 * 首条无条件交付（序列非空时窗口至少 1 条），保证游标单调前进、续读不死锁。
 */
export function paginateOutline(
  entries: OutlineEntry[],
  fromLine: number | undefined,
  limits: OutlineLimits,
  firstLineChars: number,
): OutlineWindow {
  let start = entries.length; // fromLine 越过所有起始行 ⇒ 空窗（router 报 notice，不报错）
  for (let i = 0; i < entries.length; i++) {
    if (fromLine === undefined || entries[i].line_range[0] >= fromLine) {
      start = i;
      break;
    }
  }
  let bytes = 0;
  let lines = 0;
  let end = start;
  while (end < entries.length) {
    const cost = blockFootprint(entries[end], firstLineChars);
    const over = bytes + cost.bytes > limits.maxBytes || lines + cost.lines > limits.maxLines;
    if (end > start && over) break;
    bytes += cost.bytes;
    lines += cost.lines;
    end++;
  }
  const truncated = end < entries.length;
  return {
    entries: entries.slice(start, end),
    truncated,
    next_outline_from_line: truncated ? entries[end].line_range[0] : null,
    remaining_entries: entries.length - end,
  };
}

function countNodes(nodes: IndexedNode[]): number {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
}
