/**
 * SectionReader（设计 §5.2 / PRD §3.4）：depth 组装、预算截断、content_offset 续读。
 * content_offset = 节完整原文 content 字符串上的 UTF-16 code unit 偏移（String.slice 语义）。
 */
import { CONFIG } from "../config.js";
import { estimateTokens } from "../tokenEstimator.js";
import { sliceLines } from "./sectionIndexer.js";
import type { IndexedNode } from "../types.js";

export interface ReadSectionPayload {
  section_path: string;
  depth_applied: number;
  content: string;
  content_tokens: number;
  truncated: boolean;
  remaining_tokens: number;
  next_content_offset: number | null;
  children: Array<{ section_id: string; title: string; token_estimate: number; omitted: boolean }>;
  breadcrumb: { parent?: string; siblings: string[] };
}

/** 标题去掉 "# " 前缀（wire 的 section_path 用纯文本） */
function plainTitle(node: IndexedNode): string {
  return node.title.replace(/^#+\s*/, "");
}

/** section_path：祖先标题链 "A > B > C"（经 parentId 上溯，与 id 同源稳定） */
function sectionPath(node: IndexedNode, index: Map<string, IndexedNode>): string {
  const chain: string[] = [plainTitle(node)];
  let cur = node;
  while (cur.meta.parentId !== undefined) {
    const parent = index.get(cur.meta.parentId);
    if (!parent) break;
    chain.unshift(plainTitle(parent));
    cur = parent;
  }
  return chain.join(" > ");
}

/** depth 组装：目标节直接内容 + ≤depth 层后代各节直接内容（文档序，语义上不连续处在 span 间留空隙） */
function collectIncluded(node: IndexedNode, depth: number): IndexedNode[] {
  const out: IndexedNode[] = [];
  const walk = (n: IndexedNode, level: number): void => {
    if (level > depth) return;
    for (const child of n.children) {
      out.push(child);
      walk(child, level + 1);
    }
  };
  walk(node, 1);
  return out;
}

interface Piece {
  /** 该片段归属的节（null = 目标节自身的直接内容） */
  node: IndexedNode | null;
  text: string;
  startOffset: number;
  endOffset: number;
}

function assemblePieces(
  node: IndexedNode,
  depth: number,
  source: string,
  lineStarts: number[],
): { full: string; pieces: Piece[] } {
  const included = collectIncluded(node, depth);
  const spans: Array<{ node: IndexedNode | null; startLine: number; endLine: number }> = [
    { node: null, startLine: node.lineRange[0], endLine: node.meta.directEndLine },
    ...included.map((c) => ({ node: c, startLine: c.lineRange[0], endLine: c.meta.directEndLine })),
  ];
  const pieces: Piece[] = [];
  let cursor = 0;
  const texts = spans.map((s) => sliceLines(source, lineStarts, s.startLine, s.endLine));
  for (let i = 0; i < spans.length; i++) {
    const text = texts[i]!;
    pieces.push({ node: spans[i]!.node, text, startOffset: cursor, endOffset: cursor + text.length });
    cursor += text.length + 1; // +1 为拼接用的 "\n"
  }
  return { full: texts.join("\n"), pieces };
}

/** 预算 → 字符上限：估算 prefix ≤ budget 的最大长度（二分） */
function charCapForBudget(text: string, budget: number): number {
  if (estimateTokens(text) <= budget) return text.length;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

export interface TruncationResult {
  content: string;
  truncated: boolean;
  deliveredEnd: number; // 窗口内实际交付的字符数
  remainingTokens: number;
}

/**
 * §5.2 截断流程：预算字符上限内向前找最近 "\n\n"（段落边界）；
 * 找不到则硬切（码点对齐：切点落在代理对中间时回退 1 个 code unit）。
 */
export function truncateAtBudget(full: string, offset: number, budget: number): TruncationResult {
  const window = full.slice(offset);
  if (window.length === 0) return { content: "", truncated: false, deliveredEnd: 0, remainingTokens: 0 };

  let cutAt = charCapForBudget(window, budget);
  if (cutAt < window.length) {
    const paraBoundary = window.lastIndexOf("\n\n", cutAt - 1);
    if (paraBoundary !== -1) {
      cutAt = paraBoundary + 2;
    } else {
      // 硬切 fallback：码点对齐。切点劈开代理对时前进 1 个 code unit（而非回退——
      // 回退到 0 会让续读 offset 永不前进造成死循环；前进的预算过冲 ≤1 code unit）
      const prev = window.charCodeAt(cutAt - 1);
      const next = window.charCodeAt(cutAt);
      const isHigh = prev >= HIGH_SURROGATE_MIN && prev <= HIGH_SURROGATE_MAX;
      const isLow = next >= 0xdc00 && next <= 0xdfff;
      if (isHigh && isLow) cutAt++;
    }
    cutAt = Math.min(Math.max(1, cutAt), window.length);
    const content = window.slice(0, cutAt);
    return {
      content,
      truncated: true,
      deliveredEnd: cutAt,
      remainingTokens: estimateTokens(window.slice(cutAt)),
    };
  }
  return { content: window, truncated: false, deliveredEnd: cutAt, remainingTokens: 0 };
}

/**
 * read_section 主入口。返回 payload；"已到节末尾"等非致命情形由 notices 承载（router 侧拼信封）。
 */
export function readSection(
  node: IndexedNode,
  index: Map<string, IndexedNode>,
  source: string,
  lineStarts: number[],
  depth: number,
  contentOffset: number | undefined,
): { payload: ReadSectionPayload; notices: string[] } {
  const budget = depth > 0 ? CONFIG.depthTokenBudget : CONFIG.sectionTokenBudget;
  const { full, pieces } = assemblePieces(node, depth, source, lineStarts);

  const notices: string[] = [];
  const atEnd = contentOffset !== undefined && contentOffset >= full.length;
  let content: string;
  let truncated: boolean;
  let remainingTokens = 0;
  let nextContentOffset: number | null = null;
  let deliveredGlobalEnd = full.length;

  if (atEnd) {
    content = "";
    truncated = false;
    notices.push("已到节末尾，无剩余内容");
  } else if (contentOffset !== undefined && contentOffset > 0) {
    // 续读：从 offset 原样开始（不回退到段首，避免重复内容）
    const r = truncateAtBudget(full, contentOffset, budget);
    content = r.content;
    truncated = r.truncated;
    remainingTokens = r.remainingTokens;
    deliveredGlobalEnd = contentOffset + r.deliveredEnd;
    if (truncated) nextContentOffset = deliveredGlobalEnd;
  } else {
    const r = truncateAtBudget(full, 0, budget);
    content = r.content;
    truncated = r.truncated;
    remainingTokens = r.remainingTokens;
    deliveredGlobalEnd = r.deliveredEnd;
    if (truncated) nextContentOffset = r.deliveredEnd;
  }

  // children 标注：depth 未覆盖 → omitted；被截断切掉（含部分交付）→ omitted
  const pieceByNode = new Map(pieces.map((p) => [p.node, p]));
  const childrenWire = node.children.map((child) => {
    const piece = pieceByNode.get(child);
    const included = piece !== undefined && depth >= 1;
    const omitted = !included || (truncated && piece !== undefined && piece.endOffset > deliveredGlobalEnd);
    return { section_id: child.id, title: child.title, token_estimate: child.tokenEstimate, omitted };
  });

  return {
    payload: {
      section_path: sectionPath(node, index),
      depth_applied: depth,
      content,
      content_tokens: estimateTokens(content),
      truncated,
      remaining_tokens: remainingTokens,
      next_content_offset: nextContentOffset,
      children: childrenWire,
      breadcrumb: { parent: node.meta.parentId, siblings: node.meta.siblingIds },
    },
    notices,
  };
}
