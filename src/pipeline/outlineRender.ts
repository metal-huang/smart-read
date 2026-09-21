/**
 * 大纲呈现与翻页（设计 M2.5 §4.2；裁定 7 确定性翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动）。
 *
 * 管线固定为两段：`render(评分, 标题树) → 呈现序列` → `paginate(序列, 预算, 偏移)`。
 * 呈现序列是**文档序前序遍历的扁平条目列表**，层级由 `level` 显式表达而非嵌套 children——
 * 嵌套结构切窗会出现"父在窗外、子无归属"的不可表达情形，扁平切片则让
 * 「各窗拼接 = 完整呈现序列」成为平凡事实，`outline_offset` 即序列序位（裁定 12⑤ 同一定义）。
 * 折叠是纯变换（同输入同序列、不改文档、不引入状态），且**只改默认呈现、不移除访问路径**：
 * 被折叠的深层靠父节点的 `children_count` 表意，展开路径 = `smart_read_section(被折叠节, depth=1)`。
 */
import { CONFIG } from "../config.js";
import { estimateHeuristic } from "../tokenEstimator.js";
import type { IndexedNode, OutlineEntry, RenderedOutline, StructureScore } from "../types.js";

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
 * 折叠 + 展开为呈现序列。
 * @param degraded 降级模式的段落组列表本身就是平铺形态（设计 §5.2-5）
 */
export function renderOutline(
  roots: IndexedNode[],
  score: StructureScore | undefined,
  degraded: boolean,
): RenderedOutline {
  const totalEntries = countNodes(roots);
  const keepLevels = !degraded && score !== undefined && score.score < CONFIG.strategyHintThresholds[0]
    ? CONFIG.outlineFoldKeepLevels
    : null;

  const entries: OutlineEntry[] = [];
  const walk = (nodes: IndexedNode[], depth: number): void => {
    for (const node of nodes) {
      if (keepLevels !== null && depth > keepLevels) return; // 整棵子树不呈现，由父节点 children_count 表意
      entries.push(toEntry(node));
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 1);

  const folded = keepLevels !== null && entries.length < totalEntries;
  return {
    entries,
    totalEntries,
    presentation: {
      form: degraded || folded ? "flattened" : "tree",
      folded_below_level: folded ? keepLevels : null,
    },
  };
}

/** 条目成本按启发式估算，不得为此引入 BPE 编码（设计 §4.2-6） */
const entryCost = (entry: OutlineEntry): number => estimateHeuristic(JSON.stringify(entry));

/**
 * 序列上的确定性滑动窗口：按文档序累加，装不下的留给下一窗。
 * 首条无条件交付（`entries.length > 0` 时窗口至少 1 条），保证 offset 单调前进、续读不死锁。
 */
export function paginateOutline(entries: OutlineEntry[], budget: number, offset: number): OutlineWindow {
  const start = Math.min(Math.max(0, Math.trunc(offset)), entries.length);
  let used = 0;
  let end = start;
  while (end < entries.length) {
    const cost = entryCost(entries[end]!);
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
