/**
 * 纯树导航（src 分层批 5a，2026-11-28）：IndexedNode 树上的深度、按行定位与文档序后继。
 * 从 router.ts 纯机械搬出，函数体逐字未改；只依赖 types。
 */
import type { IndexedNode } from "../types.js";
/** 嵌套深度（根为 1），wire 的 structure.max_depth。与条目的 `level`（标题井号级）不同源 */
export function maxTreeDepth(nodes: IndexedNode[]): number {
  let max = 0;
  const walk = (list: IndexedNode[], depth: number): void => {
    for (const node of list) {
      if (depth > max) max = depth;
      walk(node.children, depth + 1);
    }
  };
  walk(nodes, 1);
  return max;
}

/** 行号 → 章节：落在哪一节就取哪一节，多层嵌套时取最深的那一节（裁定 20 的"锚点"语义） */
export function sectionAtLine(roots: IndexedNode[], line: number): IndexedNode | undefined {
  let best: IndexedNode | undefined;
  const walk = (nodes: IndexedNode[]): void => {
    for (const node of nodes) {
      const [start, end] = node.lineRange;
      if (line >= start && line <= end) {
        best = node;
        walk(node.children);
      }
    }
  };
  walk(roots);
  return best;
}

/**
 * 文档顺序（前序扁平序列）里的下一节（裁定 25：读完叶子节时 hint 指它，不再指 status）。
 * 索引进程的 collectFlat 就是这个序列，但它不进缓存——这里在 roots 上前序走一遍现找，
 * O(节数) 指针跳转，与 locateSection 的标题比对同量级。已是全文最后一节时返回 undefined。
 */
export function nextInDocOrder(roots: IndexedNode[], node: IndexedNode): IndexedNode | undefined {
  let prev: IndexedNode | undefined;
  let nxt: IndexedNode | undefined;
  const walk = (nodes: IndexedNode[]): void => {
    for (const n of nodes) {
      if (nxt !== undefined) return;
      if (prev === node) {
        nxt = n;
        return;
      }
      prev = n;
      walk(n.children);
    }
  };
  walk(roots);
  return nxt;
}

/**
 * 跳过 node 整棵子树后的下一个标题（先根序里 node 子树之后访问的第一个节点）。
 * 与 nextInDocOrder 的分工：后者是严格先根后继——对容器节返回第一个子节（「往下展开」）；
 * 本函数是兄弟后继——对容器节返回子树之后的首个标题（「顺序读完往后翻」），对叶子节两者恒等。
 * 三态回传（2026-10-10 对抗审查红项修复：初版把「本层无右兄弟」的 undefined 当已找到上抛，
 * 嵌套末容器——如 甲一乙——会丢掉祖先层的 甲二）：NOT_FOUND=node 不在本子树；EXHAUSTED=node
 * 在本子树且子树后本层再无兄弟——上层收到 EXHAUSTED 在**自己这层**的余下兄弟里接着找，逐层接力。
 */
export function nextAfterSubtree(roots: IndexedNode[], node: IndexedNode): IndexedNode | undefined {
  const NOT_FOUND = Symbol("not-found");
  const EXHAUSTED = Symbol("exhausted");
  const walk = (nodes: IndexedNode[]): IndexedNode | typeof NOT_FOUND | typeof EXHAUSTED => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n === node) return nodes[i + 1] ?? EXHAUSTED;
      if (n.children.length > 0) {
        const r = walk(n.children);
        if (r === NOT_FOUND) continue;
        if (r === EXHAUSTED) return nodes[i + 1] ?? EXHAUSTED;
        return r;
      }
    }
    return NOT_FOUND;
  };
  const r = walk(roots);
  return r === NOT_FOUND || r === EXHAUSTED ? undefined : r;
}

/** 与给定行号最近的一节（区间外的垂直距离优先，等距取靠前的）——查无时要能给"可抄的坐标" */
export function nearestNode(nodes: IndexedNode[], line: number): IndexedNode | undefined {
  const distance = (n: IndexedNode): number =>
    line < n.lineRange[0] ? n.lineRange[0] - line : line > n.lineRange[1] ? line - n.lineRange[1] : 0;
  return [...nodes].sort((a, b) => distance(a) - distance(b) || a.lineRange[0] - b.lineRange[0])[0];
}
