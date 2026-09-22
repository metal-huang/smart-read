/**
 * 大纲呈现与翻页（设计 M2.5 §4.2；裁定 7 确定性翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动，
 * 另加规模触发面：目录大到翻不完时先给前两层骨架，2026-09-22 裁定）。
 *
 * 管线固定为两段：`render(评分, 标题树) → 呈现序列` → `paginate(序列, 预算, 偏移)`。
 * 呈现序列是**文档序前序遍历的扁平条目列表**，层级由 `level` 显式表达而非嵌套 children——
 * 嵌套结构切窗会出现"父在窗外、子无归属"的不可表达情形，扁平切片则让
 * 「各窗拼接 = 完整呈现序列」成为平凡事实，`outline_offset` 即序列序位（裁定 12⑤ 同一定义）。
 * **对外载体是 Markdown 目录行**（裁定 20，见 `outlineLine`）：内部模型仍带 `level` 与正文首行，
 * 但两者都不出网——层级由标题原文自带的井号表达，正文首行按裁定不进目录。
 * 折叠是纯变换（同输入同序列、不改文档、不引入状态），且**只改默认呈现、不移除访问路径**：
 * 被折叠的深层靠父节点的 `children_count` 表意，展开路径 = `smart_read_section(被折叠行的行号, depth=1)`。
 */
import { CONFIG } from "../config.js";
import { estimateHeuristic } from "../tokenEstimator.js";
import type { IndexedNode, OutlineEntry, Presentation, RenderedOutline, StructureScore } from "../types.js";

export type { OutlineEntry, Presentation, RenderedOutline } from "../types.js";

/** 本窗交付内容 */
export interface OutlineWindow {
  entries: OutlineEntry[];
  truncated: boolean;
  next_outline_offset: number | null;
}

function toEntry(node: IndexedNode): OutlineEntry {
  return {
    section_id: node.id,
    title: node.title,
    level: node.level,
    line_range: node.lineRange,
    token_estimate: node.tokenEstimate,
    summary_preview: node.preview,
    children_count: node.children.length,
  };
}

/**
 * 折叠 + 档位 + preview 策略，产出呈现序列。
 * @param degraded 降级模式的段落组列表本身就是平铺形态（设计 §5.2-5）
 * @param totalTokens 全文精确 token，用于判断"导航是否比正文还贵"（裁定 12③）
 */
export function renderOutline(
  roots: IndexedNode[],
  score: StructureScore | undefined,
  degraded: boolean,
  totalTokens: number,
): RenderedOutline {
  const totalEntries = countNodes(roots);
  // 折叠的两个触发面：①评分落入稀疏档（裁定 3，结构不可信就别全铺开）；②目录大到翻不完（2026-09-22 裁定"先给骨架"）。
  // 两者复用同一条折叠线：骨架层数不该由缺陷种类决定。
  const sparse = score !== undefined && score.score < CONFIG.strategyHintThresholds[0];
  const huge = totalEntries > CONFIG.outlineSkeletonEntryThreshold;
  const keepLevels = !degraded && (sparse || huge) ? CONFIG.outlineFoldKeepLevels : null;

  const full: OutlineEntry[] = [];
  const walk = (nodes: IndexedNode[], depth: number): void => {
    for (const node of nodes) {
      if (keepLevels !== null && depth > keepLevels) return; // 整棵子树不呈现，由父节点 children_count 表意
      full.push(toEntry(node));
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 1);

  const folded = keepLevels !== null && full.length < totalEntries;
  // compact 档由密度触发，与评分无关：wide 型"结构好但导航贵"（评分 1.0 却要为 13 字符正文背 2158 token）
  // 也必须瘦身。判据用满配成本，否则降档后自我豁免。
  const fullCost = full.reduce((sum, e) => sum + lineCost(e), 0);
  const compact = !degraded && !folded && totalTokens > 0 && fullCost > totalTokens * CONFIG.outlineCompactOverheadRatio;
  const form: Presentation["form"] = degraded || folded ? "flattened" : compact ? "compact" : "tree";
  const previewCap = compact ? CONFIG.compactPreviewChars : CONFIG.overviewPreviewChars;
  const entries = full.map((e) => ({
    ...e,
    // 内部节点的 preview 无导航价值（子节标题本身就是线索），一律不给（裁定 12②）
    summary_preview: e.children_count > 0 ? "" : e.summary_preview.slice(0, previewCap),
  }));

  return {
    entries,
    totalEntries,
    presentation: {
      form,
      folded_below_level: folded ? keepLevels : null,
      // 裁定 20：大纲只有一种载体。rows/json 仍在枚举里，是给列表类负载（将来的 search）留的
      encoding: "markdown",
    },
  };
}

/** 规模缩写：≥1000 给一位小数的 k（2629 → `2.6k`，1000 → `1k`），以下直给 */
function compactTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
}

/**
 * 大纲行的对外载体（裁定 20）：`标题原文 {起-止 子节数 规模}`。
 * **井号来自原文**——D1 逐字保真之后 `title` 本身就含源文件的 `#`，此处不再按 level 合成，
 * 于是层级列整列免掉，且这一行逐字等于源文件那一行（setext 标题因此不带井号，按裁定不补）。
 */
export function outlineLine(entry: OutlineEntry): string {
  const [start, end] = entry.line_range;
  return `${entry.title} {${start}-${end} ${entry.children_count} ${compactTokens(entry.token_estimate)}}`;
}

/** 本窗的目录文本（一行一条，文档序） */
export function renderOutlineLines(entries: OutlineEntry[]): string {
  return entries.map(outlineLine).join("\n");
}

/** 成本按渲染出的行估算（裁定 20 换了载体，口径随载体走），不得为此引入 BPE 编码（设计 §4.2-6） */
const lineCost = (entry: OutlineEntry): number => estimateHeuristic(outlineLine(entry));

/**
 * 序列上的确定性滑动窗口：按文档序累加，装不下的留给下一窗。
 * 首条无条件交付（`entries.length > 0` 时窗口至少 1 条），保证 offset 单调前进、续读不死锁。
 */
export function paginateOutline(entries: OutlineEntry[], budget: number, offset: number): OutlineWindow {
  const start = Math.min(Math.max(0, Math.trunc(offset)), entries.length);
  let used = 0;
  let end = start;
  while (end < entries.length) {
    const cost = lineCost(entries[end]!);
    if (end > start && used + cost > budget) break;
    used += cost;
    end++;
  }
  const truncated = end < entries.length;
  return { entries: entries.slice(start, end), truncated, next_outline_offset: truncated ? end : null };
}

function countNodes(nodes: IndexedNode[]): number {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
}
