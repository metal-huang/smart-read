/**
 * IndexedNode 树导航辅助函数：最大深度、按行定位、文档序后继与最近节点。
 */
import type { IndexedNode } from "../types.js";
/** 嵌套深度（根为 1），供 structure.max_depth（与标题井号级 `level` 不同源） */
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

/** 行号 → 章节：落在哪一节就取哪一节，多层嵌套时取最深的一节 */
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
 * 文档前序序列中的下一节（已是最后一节时返回 undefined）。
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
 * 跳过 node 整棵子树后的下一个标题（对容器节跳过所有子节，对叶子节与 nextInDocOrder 等价）。
 * 三态回传：NOT_FOUND 表示不在此子树；EXHAUSTED 表示在本子树但无右兄弟，交由上层继续在祖先兄弟中查找。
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
