/**
 * SectionReader（设计 §5.2 / PRD §3.4）：depth 组装、预算截断、content_offset 续读。
 * content_offset = 节完整原文 content 字符串上的 UTF-16 code unit 偏移（String.slice 语义）。
 */
import { CONFIG } from "../config.js";
import { estimateTokens } from "../tokenEstimator.js";
import { sliceLines } from "./sectionIndexer.js";
import type { IndexedNode, SectionHandle } from "../types.js";

export interface ReadSectionPayload {
  /** 内容寻址的章节标识：入口已换成行号（裁定 20），本字段仅供交叉引用与"同节续读"；散行区读取（裁定① 2026-09-27）不是章节，为 null */
  section_id: string | null;
  /** 该节的行号范围（1-based inclusive），与大纲行的尾注同源 */
  line_range: [number, number];
  /** 祖先标题链；散行区没有标题，为 null */
  section_path: string | null;
  depth_applied: number;
  content: string;
  content_tokens: number;
  /**
   * 双重量（2026-10-06 台账 P1-1，产品主人拍板）：让调用方看清本节的大小分布——
   * `direct_tokens` = 本节自身直接内容（标题行至 directEndLine，depth=0 一跳的交付对象）的折算 token；
   * `subtree_tokens` = 整棵子树（含全部后代）的折算 token。纯容器章节：direct≈标题行、subtree 巨大。
   * 两值都是解析期的全量估算（与截断无关），与 children[].token_estimate 同尺同源。
   */
  direct_tokens: number;
  subtree_tokens: number;
  truncated: boolean;
  remaining_tokens: number;
  next_content_offset: number | null;
  children: Array<{ section_id: string; line: number; title: string; token_estimate: number; omitted: boolean }>;
  /**
   * 同级只给邻位与总数（设计 §7.1 E 裁定）：字段数恒定，不随兄弟节数增长。
   * 裁定 25（2026-09-27）：parent/prev/next 从 section_id 换成可抄把手——拿着 id 调不了 section，
   * "还能去哪"必须连"怎么去"一起给。无此方向时键缺席（不给 null）。
   */
  breadcrumb: { parent?: SectionHandle; prev?: SectionHandle; next?: SectionHandle; siblings_total: number };
}

/** 标题去掉 "# " 前缀（wire 的 section_path 用纯文本） */
function plainTitle(node: IndexedNode): string {
  // 剥的是**已知标题**行首的井号：节点由 remark 的 heading 节点给出，此处不判定任何结构，
  // 属裁定 20「标题逐字保真、消费侧自行剥前缀」的消费端动作，不是正则解析结构。
  // eslint-disable-next-line smart-read/no-regex-markdown -- 输入已是 AST 认定的标题文本，仅剥显示前缀
  return node.title.replace(/^#+\s*/, "");
}

/**
 * 一节的可抄把手（裁定 25）：breadcrumb 三向共用这一份——行号区间与目录尾注同源。
 * 2026-10-06 裁定 32 §6.2：`upto` **不再是入参**（照抄进 section 会吃 zod strict -32602），
 * 印刷面保留纯为导航——「这节到哪行结束」是有用信息。`line` 侧对应入参名是 `section_line`。
 */
function sectionHandle(node: IndexedNode): SectionHandle {
  return { line: node.lineRange[0], upto: node.lineRange[1], title: plainTitle(node) };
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
    const text = texts[i];
    pieces.push({ node: spans[i].node, text, startOffset: cursor, endOffset: cursor + text.length });
    cursor += text.length + 1; // +1 为拼接用的 "\n"
  }
  return { full: texts.join("\n"), pieces };
}

/**
 * 预算 → 切点：比值法（设计 §3.2-4），取代原"整窗编码 + 二分"。
 *
 * 原实现的成本是 O(窗长)：每次续读都要把剩余全文编码一遍（实测 61.6 万字符的巨型节
 * 单跳 5.8 秒）。本法先编码一个**有界样本**（≤ 预算×4 字符）得到局部"字符/token 密度"，
 * 据密度定候选切点，再对候选前缀做至多 2 次精确编码校正——每次编码规模都是预算量级，
 * 与文档大小无关。样本覆盖整窗时窗口 token 为精确值，否则为估算（字段名本就是 estimate）。
 */
const SAMPLE_CHARS_PER_BUDGET_TOKEN = 4;
const MAX_CORRECTIONS = 2;

interface WindowFit {
  /** 预算内可交付的字符数（未做段落边界回退前的硬切点） */
  cutChars: number;
  truncated: boolean;
  /** 整窗 token（精确或密度估算，见上） */
  windowTokens: number;
  /** cutChars 的精确 token */
  cutTokens: number;
}

function fitWindow(window: string, budget: number): WindowFit {
  const chars = window.length;
  const sampleLen = Math.min(chars, budget * SAMPLE_CHARS_PER_BUDGET_TOKEN);
  const sampleTokens = estimateTokens(window.slice(0, sampleLen));
  const density = sampleTokens > 0 ? sampleLen / sampleTokens : SAMPLE_CHARS_PER_BUDGET_TOKEN; // 字符/token
  const windowTokens = sampleLen === chars ? sampleTokens : Math.ceil(chars / density);
  if (windowTokens <= budget) {
    // 整窗装得下：此时窗长 ≤ 预算×密度，编码规模受预算约束而非文档规模约束
    return {
      cutChars: chars,
      truncated: false,
      windowTokens,
      cutTokens: sampleLen === chars ? sampleTokens : estimateTokens(window),
    };
  }

  let cut = Math.min(chars, Math.max(1, Math.floor(budget * density)));
  let tokens = estimateTokens(window.slice(0, cut));
  for (let i = 0; i < MAX_CORRECTIONS && tokens > budget && cut > 1; i++) {
    cut = Math.max(1, Math.floor(cut * (budget / tokens)));
    tokens = estimateTokens(window.slice(0, cut));
  }
  return { cutChars: cut, truncated: cut < chars, windowTokens, cutTokens: tokens };
}

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

export interface TruncationResult {
  content: string;
  truncated: boolean;
  deliveredEnd: number; // 窗口内实际交付的字符数
  contentTokens: number; // 交付部分的精确 token
  remainingTokens: number; // 剩余 token = 整窗 − 交付（设计 §3.2-5，不再编码剩余全文）
}

/**
 * §5.2 截断流程：预算字符上限内向前找最近段间隔（段落边界，LF 为 "\n\n"、CRLF 为 "\r\n\r\n"）；
 * 找不到则硬切（码点对齐：切点落在代理对中间时前进 1 个 code unit）。
 */
export function truncateAtBudget(full: string, offset: number, budget: number): TruncationResult {
  const window = full.slice(offset);
  if (window.length === 0) {
    return { content: "", truncated: false, deliveredEnd: 0, contentTokens: 0, remainingTokens: 0 };
  }

  const fit = fitWindow(window, budget);
  if (!fit.truncated) {
    return {
      content: window,
      truncated: false,
      deliveredEnd: window.length,
      contentTokens: fit.cutTokens,
      remainingTokens: 0,
    };
  }

  let cut = fit.cutChars;
  // 段间隔兼容 CRLF（2026-10-06 P0-3 修复，与 router.paragraphStartOffset 同源同改）：
  // CRLF 文档只找 "\n\n" 永不命中会一路退到硬切
  const lfBoundary = window.lastIndexOf("\n\n", cut - 1);
  const crlfBoundary = window.lastIndexOf("\r\n\r\n", cut - 1);
  if (crlfBoundary > lfBoundary) {
    cut = crlfBoundary + 4;
  } else if (lfBoundary !== -1) {
    cut = lfBoundary + 2;
  } else {
    // 硬切 fallback：码点对齐。切点劈开代理对时前进 1 个 code unit（而非回退——
    // 回退到 0 会让续读 offset 永不前进造成死循环；前进的预算过冲 ≤1 code unit）
    const prev = window.charCodeAt(cut - 1);
    const next = window.charCodeAt(cut);
    const isHigh = prev >= HIGH_SURROGATE_MIN && prev <= HIGH_SURROGATE_MAX;
    const isLow = next >= 0xdc00 && next <= 0xdfff;
    if (isHigh && isLow) cut++;
  }
  cut = Math.min(Math.max(1, cut), window.length);
  const content = window.slice(0, cut);
  const contentTokens = cut === fit.cutChars ? fit.cutTokens : estimateTokens(content);
  return {
    content,
    truncated: true,
    deliveredEnd: cut,
    contentTokens,
    remainingTokens: Math.max(0, fit.windowTokens - contentTokens),
  };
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
  let contentTokens = 0;
  let remainingTokens = 0;
  let nextContentOffset: number | null = null;
  let deliveredGlobalEnd = full.length;

  if (atEnd) {
    content = "";
    truncated = false;
    notices.push("已到节末尾，无剩余内容");
  } else {
    // 首轮与续读同一条路径：offset=0 与 offset>0 只差起点，续读不回退到段首以免重复内容
    const r = truncateAtBudget(full, contentOffset ?? 0, budget);
    content = r.content;
    truncated = r.truncated;
    contentTokens = r.contentTokens;
    remainingTokens = r.remainingTokens;
    deliveredGlobalEnd = (contentOffset ?? 0) + r.deliveredEnd;
    if (truncated) nextContentOffset = deliveredGlobalEnd;
  }

  // children 标注：depth 未覆盖 → omitted；被截断切掉（含部分交付）→ omitted；
  // 头侧截断（start_from_line 中点入场，2026-10-04 P4）→ 起点在片段之后的子节同样 omitted（它的头部未交付）
  const startGlobal = contentOffset ?? 0;
  const pieceByNode = new Map(pieces.map((p) => [p.node, p]));
  const childrenWire = node.children.map((child) => {
    const piece = pieceByNode.get(child);
    const included = piece !== undefined && depth >= 1;
    const omitted =
      !included ||
      (piece !== undefined &&
        ((truncated && piece.endOffset > deliveredGlobalEnd) || (!atEnd && piece.startOffset < startGlobal)));
    return {
      section_id: child.id,
      line: child.lineRange[0],
      title: child.title,
      token_estimate: child.tokenEstimate,
      omitted,
    };
  });

  // 裁定 25：邻位 id → 可抄把手。无此方向（或索引缺失，属不可能但别炸）时键缺席，与 wire 现风格一致
  const handleOf = (id: string | undefined): SectionHandle | undefined => {
    const target = id === undefined ? undefined : index.get(id);
    return target === undefined ? undefined : sectionHandle(target);
  };
  const parent = handleOf(node.meta.parentId);
  const prev = handleOf(node.meta.prevSiblingId);
  const next = handleOf(node.meta.nextSiblingId);

  return {
    payload: {
      section_id: node.id,
      line_range: node.lineRange,
      section_path: sectionPath(node, index),
      depth_applied: depth,
      content,
      content_tokens: contentTokens,
      direct_tokens: node.meta.directTokenEstimate,
      subtree_tokens: node.tokenEstimate,
      truncated,
      remaining_tokens: remainingTokens,
      next_content_offset: nextContentOffset,
      children: childrenWire,
      breadcrumb: {
        ...(parent ? { parent } : {}),
        ...(prev ? { prev } : {}),
        ...(next ? { next } : {}),
        siblings_total: node.meta.siblingsTotal,
      },
    },
    notices,
  };
}

/**
 * 散行区读取（2026-09-27 裁定①：frontmatter 可搜的配套协议）：首标题前的行不属于任何章节，
 * 但 search 印出的行号必须是有效把手——直接返回该区域原文，不冒充节（section_id/section_path
 * 为 null、无面包屑无子节），截断续读复用同一预算机制。
 */
export function readPreamble(
  source: string,
  lineStarts: number[],
  endLine: number,
  contentOffset: number | undefined,
): { payload: ReadSectionPayload; notices: string[] } {
  const full = sliceLines(source, lineStarts, 1, endLine);
  const notices: string[] = [];
  let content = "";
  let truncated = false;
  let contentTokens = 0;
  let remainingTokens = 0;
  let nextContentOffset: number | null = null;
  if (contentOffset !== undefined && contentOffset >= full.length) {
    notices.push("已到末尾，无剩余内容");
  } else {
    const r = truncateAtBudget(full, contentOffset ?? 0, CONFIG.sectionTokenBudget);
    content = r.content;
    truncated = r.truncated;
    contentTokens = r.contentTokens;
    remainingTokens = r.remainingTokens;
    if (truncated) nextContentOffset = (contentOffset ?? 0) + r.deliveredEnd;
  }
  return {
    payload: {
      section_id: null,
      line_range: [1, endLine],
      section_path: null,
      depth_applied: 0,
      content,
      content_tokens: contentTokens,
      // 散行区无子节：双重量同值，恒等于该区域整体估算——与截断/续读窗口无关（2026-10-07
      // 复审 P2-1：曾取 contentTokens+remainingTokens，那是"从 offset 起剩余窗口"的值，
      // 续读页会随窗口缩水，与字段语义"全量估算"矛盾）。散行区已读入内存，一次编码成本可忽略
      direct_tokens: estimateTokens(full),
      subtree_tokens: estimateTokens(full),
      truncated,
      remaining_tokens: remainingTokens,
      next_content_offset: nextContentOffset,
      children: [],
      breadcrumb: { siblings_total: 0 },
    },
    notices,
  };
}
