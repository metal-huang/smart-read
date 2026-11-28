/**
 * SectionReader（设计 §5.2 / PRD §3.4）：depth 组装、预算截断、content_offset 续读。
 * content_offset = 节完整原文 content 字符串上的 UTF-16 code unit 偏移（String.slice 语义）。
 */
import { CONFIG } from "../config.js";
import { capSectionChildren, type SectionChildWire } from "./outlineRender.js";
import { truncateHeading } from "../util/text/truncateHeading.js";
import { sliceLines } from "../util/text/sliceLines.js";
import type { IndexedNode, ParagraphMap, SectionHandle } from "../types.js";

/**
 * section 响应 payload 的出网形态。
 *
 * 2026-11-27（DESIGN 去掉wire上的section_id）：内容寻址的 `section_id` 已从 wire 移除——顶层与
 * `children[]` 都不再回带。内部索引仍按它键控（`ParsedDoc.index`、tags 键、`paragraphMapCache`、
 * `SearchSectionDoc.id`），但**它从来不是入参**（入口只有 `heading` / `section_line`），回带它只增体积；
 * 且它内嵌同名去重后缀与截断规则，调用方自行拼反而拼不出同样的串，是个误导源。故不新增替代字段——
 * 真要一个标识，拿目录里的标题链自拼即可。
 */
export interface ReadSectionPayload {
  /** 该节的行号范围（1-based inclusive），与大纲行的尾注同源 */
  line_range: [number, number];
  /** 祖先标题链；文头零散行没有标题，为 null */
  section_path: string | null;
  depth_applied: number;
  content: string;
  /** 交付内容的 UTF-8 字节数（E1：原 content_tokens 折算退役） */
  content_bytes: number;
  /**
   * 双重量（2026-10-06 台账 P1-1，产品主人拍板）：让调用方看清本节的大小分布——
   * `direct_bytes` = 本节自身直接内容（标题行至 directEndLine，depth=0 一跳的交付对象）的 UTF-8 字节数；
   * `subtree_bytes` = 整棵子树（含全部后代）的字节数。纯容器章节：direct≈标题行、subtree 巨大。
   * 两值都是解析期的全量计量（与截断无关），与 children[].size_bytes 同尺同源。
   */
  direct_bytes: number;
  subtree_bytes: number;
  truncated: boolean;
  /** 截断后剩余内容的字节数 = 整窗 − 交付（E1：原 remaining_tokens） */
  remaining_bytes: number;
  next_content_offset: number | null;
  children: SectionChildWire[];
  /** 直接子节总数与本次清单窗口；文头零散行恒为零值 */
  children_total: number;
  children_truncated: boolean;
  /** 清单截短时 = 目标节起始行，供现有 outline 恢复；否则 null */
  children_outline_from_line: number | null;
  /**
   * 平铺超长节段落线索菜单（2026-11-18 DESIGN 方案乙）：仅当本节响应 truncated=true 且无真子节时出现，
   * 由 router 在读后按需重解析本节直接内容区间构造后挂上；有子节的节与文头零散行不带此字段。
   */
  paragraph_map?: ParagraphMap;
  /**
   * 同级只给邻位与总数（设计 §7.1 E 裁定）：字段数恒定，不随兄弟节数增长。
   * 裁定 25（2026-09-27）：parent/prev/next 从 section_id 换成可抄定位凭据——拿着 id 调不了 section，
   * "还能去哪"必须连"怎么去"一起给。无此方向时键缺席（不给 null）。
   */
  breadcrumb: { parent?: SectionHandle; prev?: SectionHandle; next?: SectionHandle; siblings_total: number };
}

/**
 * 标题类元数据的出网形态（2026-10-09 台账 P1-11）：截到 sectionMetaTitleChars 码位并带同族可见标记。
 * 根因是 node.title = 标题行原文、长度只受文件上限约束——6000 码位标题的 children/breadcrumb/section_path
 * 曾把 section 响应撑到 40 KB 闸的 9 倍。截断后回传定位不破：抄回 heading 时入口先剥同族标记
 * （stripTruncMark）、再走既有的前缀匹配一级；同前缀撞名由同响应里的 line 消歧。
 */
const cpLength = (text: string): number => Array.from(text).length;

function metaTitle(text: string): string {
  return truncateHeading(text, CONFIG.sectionMetaTitleChars);
}

/** 标题去掉 "# " 前缀（wire 的 section_path 用纯文本） */
function plainTitle(node: IndexedNode): string {
  // 剥的是**已知标题**行首的井号：节点由 remark 的 heading 节点给出，此处不判定任何结构，
  // 属裁定 20「标题逐字保真、消费侧自行剥前缀」的消费端动作，不是正则解析结构。
  // eslint-disable-next-line smart-read/no-regex-markdown -- 输入已是 AST 认定的标题文本，仅剥显示前缀
  return node.title.replace(/^#+\s*/, "");
}

/**
 * 一节的可抄定位凭据（裁定 25）：breadcrumb 三向共用这一份——行号区间与目录尾注同源。
 * 2026-10-06 裁定 32 §6.2：`upto` **不再是入参**（照抄进 section 会吃 zod strict -32602），
 * 印刷面保留纯为导航——「这节到哪行结束」是有用信息。`line` 侧对应入参名是 `section_line`。
 */
function sectionHandle(node: IndexedNode): SectionHandle {
  return { line: node.lineRange[0], upto: node.lineRange[1], title: metaTitle(plainTitle(node)) };
}

function sectionChain(node: IndexedNode, index: Map<string, IndexedNode>): IndexedNode[] {
  const chain = [node];
  let cur = node;
  while (cur.meta.parentId !== undefined) {
    const parent = index.get(cur.meta.parentId);
    if (!parent) break;
    chain.unshift(parent);
    cur = parent;
  }
  return chain;
}

/** section_path：祖先标题链 "A > B > C"（经 parentId 上溯，与 id 同源稳定）。组件与整链双闸（台账 P1-11） */
function sectionPath(node: IndexedNode, index: Map<string, IndexedNode>): string {
  const chain = sectionChain(node, index).map((n) => metaTitle(plainTitle(n)));
  return truncateHeading(chain.join(" > "), CONFIG.sectionPathMaxChars);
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
 * 内容预算双闸（2026-11-17）：字节 + 码元。装得下 = 字节 ≤ maxBytes 且 码元 ≤ maxCodepoints，任一超即超预算。
 * 字节与码元是两把独立的尺：中文 3 字节/码元、西文 1 字节/码元，单字节闸会让中文可读量只有西文三分之一。
 */
export interface ContentBudget {
  maxBytes: number;
  maxCodepoints: number;
}

/** 单码点的 UTF-8 字节数（1/2/3/4），用于增量计量，免去逐字符 Buffer.byteLength 的开销 */
function utf8BytesOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

interface WindowFit {
  /** 预算内可交付的 code unit 数（未做段落边界回退前的硬切点；offset 语义即 String.slice 的 code unit 偏移） */
  cutChars: number;
  truncated: boolean;
  /** 整窗字节（精确值） */
  windowBytes: number;
  /** cutChars 前缀的精确字节 */
  cutBytes: number;
}

/**
 * 预算 → 切点（2026-11-17 双闸）：从头按 Unicode 码点正向累加，字节或码元任一将越上限即停，
 * 返回码点对齐的 code unit 切点。正向累加的迭代次数受"预算量级"约束（最多约 maxCodepoints 个码点），
 * 与文档大小无关——超大 window 也只扫到触顶处即停；窗内总量一次精确算出（O(窗长)，C 层计量）。
 */
function fitWindow(window: string, budget: ContentBudget): WindowFit {
  const windowBytes = Buffer.byteLength(window, "utf8");
  let cutChars = 0;
  let cutBytes = 0;
  let codepoints = 0;
  let exceeded = false;
  for (const ch of window) {
    const cp = ch.codePointAt(0)!;
    const b = utf8BytesOfCodePoint(cp);
    if (codepoints + 1 > budget.maxCodepoints || cutBytes + b > budget.maxBytes) {
      exceeded = true;
      break;
    }
    codepoints++;
    cutBytes += b;
    cutChars += ch.length; // 代理对占 2 个 code unit，累加即得码点对齐的偏移
  }
  if (!exceeded) {
    return { cutChars, truncated: false, windowBytes, cutBytes: windowBytes };
  }
  if (cutChars === 0) {
    // 首个码点就超任一闸：仍交付这一个完整码点。预算过冲至多 1 码点，但续读游标必须前进（否则死循环），
    // 且切点落在码点边界、不劈开代理对（取代旧实现事后修补孤立代理项的做法）。
    const cp = window.codePointAt(0)!;
    cutChars = cp > 0xffff ? 2 : 1;
    cutBytes = utf8BytesOfCodePoint(cp);
  }
  return { cutChars, truncated: cutChars < window.length, windowBytes, cutBytes };
}

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

export interface TruncationResult {
  content: string;
  truncated: boolean;
  deliveredEnd: number; // 窗口内实际交付的字符数
  contentBytes: number; // 交付部分的精确字节
  remainingBytes: number; // 剩余字节 = 整窗 − 交付（设计 §3.2-5，全局字节一次算出）
}

/**
 * §5.2 截断流程：字节与码元双闸内向前找最近段间隔（段落边界，LF 为 "\n\n"、CRLF 为 "\r\n\r\n"）；
 * 找不到则硬切（切点已由 fitWindow 落在码点边界，回头再码点对齐一次以防段落边界落在代理对中间）。
 */
export function truncateAtBudget(full: string, offset: number, budget: ContentBudget): TruncationResult {
  const window = full.slice(offset);
  if (window.length === 0) {
    return { content: "", truncated: false, deliveredEnd: 0, contentBytes: 0, remainingBytes: 0 };
  }

  const fit = fitWindow(window, budget);
  if (!fit.truncated) {
    return {
      content: window,
      truncated: false,
      deliveredEnd: window.length,
      contentBytes: fit.cutBytes,
      remainingBytes: 0,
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
  const contentBytes = cut === fit.cutChars ? fit.cutBytes : Buffer.byteLength(content, "utf8");
  return {
    content,
    truncated: true,
    deliveredEnd: cut,
    contentBytes,
    remainingBytes: Math.max(0, fit.windowBytes - contentBytes),
  };
}

/**
 * 解析本次使用的内容预算：router 显式传入（40KB 回校时收紧字节）优先；
 * 否则按 depth 取配置里的字节 + 码元双闸。
 */
function resolveContentBudget(depth: number, explicit: ContentBudget | undefined): ContentBudget {
  if (explicit) return explicit;
  return depth > 0
    ? { maxBytes: CONFIG.depthByteBudget, maxCodepoints: CONFIG.depthByteBudgetMaxCodepoints }
    : { maxBytes: CONFIG.sectionByteBudget, maxCodepoints: CONFIG.sectionByteBudgetMaxCodepoints };
}

/** children 清单截短的先撞闸文案（notice 用）：count / codepoints / bytes / both 四态取名 */
function childrenGateLabel(limitedBy: string | null): string {
  switch (limitedBy) {
    case "count":
      return `the ${CONFIG.sectionChildrenMaxCount}-child count limit`;
    case "codepoints":
      return `the ${CONFIG.sectionChildrenMaxCodepoints}-codepoint Unicode budget`;
    case "both":
      return `the ${CONFIG.sectionChildrenMaxBytes}-byte and ${CONFIG.sectionChildrenMaxCodepoints}-codepoint budgets (both hit at once)`;
    default:
      return `the ${CONFIG.sectionChildrenMaxBytes}-byte UTF-8 JSON budget`;
  }
}

/**
 * read_section 主入口。返回 payload；"已到节末尾"等非致命情形由 notices 承载（router 侧拼响应包装）。
 */
export function readSection(
  node: IndexedNode,
  index: Map<string, IndexedNode>,
  source: string,
  lineStarts: number[],
  depth: number,
  contentOffset: number | undefined,
  contentBudget?: ContentBudget,
): { payload: ReadSectionPayload; notices: string[] } {
  // 默认双闸预算；router 在最终 JSON 超 40KB 闸时用更小的字节预算重建整份 payload（码元闸保持配置值），
  // 因为整响应闸是字节口径，收紧字节预算即可收敛。
  const budget = resolveContentBudget(depth, contentBudget);
  const { full, pieces } = assemblePieces(node, depth, source, lineStarts);

  const notices: string[] = [];
  const atEnd = contentOffset !== undefined && contentOffset >= full.length;
  let content: string;
  let truncated: boolean;
  let contentBytes = 0;
  let remainingBytes = 0;
  let nextContentOffset: number | null = null;
  let deliveredGlobalEnd = full.length;

  if (atEnd) {
    content = "";
    truncated = false;
    notices.push("Already at the end of this section; no content remains");
  } else {
    // 首轮与续读同一条路径：offset=0 与 offset>0 只差起点，续读不回退到段首以免重复内容
    const r = truncateAtBudget(full, contentOffset ?? 0, budget);
    content = r.content;
    truncated = r.truncated;
    contentBytes = r.contentBytes;
    remainingBytes = r.remainingBytes;
    deliveredGlobalEnd = (contentOffset ?? 0) + r.deliveredEnd;
    if (truncated) nextContentOffset = deliveredGlobalEnd;
  }

  // children 标注：depth 未覆盖 → omitted；被截断切掉（含部分交付）→ omitted；
  // 头侧截断（start_from_line 中点入场，2026-10-04 P4）→ 起点在片段之后的子节同样 omitted（它的头部未交付）
  const startGlobal = contentOffset ?? 0;
  const pieceByNode = new Map(pieces.map((p) => [p.node, p]));
  const allChildrenWire = node.children.map((child) => {
    const piece = pieceByNode.get(child);
    const included = piece !== undefined && depth >= 1;
    const omitted =
      !included ||
      (piece !== undefined &&
        ((truncated && piece.endOffset > deliveredGlobalEnd) || (!atEnd && piece.startOffset < startGlobal)));
    return {
      line: child.lineRange[0],
      // 台账 P1-11：标题原文直出曾是响应无预算的根因之一；children[].title 带 ATX 井号（与目录行同形）
      title: metaTitle(child.title),
      size_bytes: child.sizeBytes,
      omitted,
    };
  });
  const childrenWindow = capSectionChildren(allChildrenWire);
  const childrenWire = childrenWindow.children;
  if (childrenWindow.truncated) {
    const gate = childrenGateLabel(childrenWindow.limitedBy);
    notices.push(
      `Section children list truncated: delivered ${childrenWire.length} of ${childrenWindow.total} direct children in document order; ${gate} stopped the prefix. Use the smart_read_outline hint from this section's start line to recover every direct child`,
    );
  }

  // 裁定 25：邻位 id → 可抄定位凭据。无此方向（或索引缺失，属不可能但别炸）时键缺席，与 wire 现风格一致
  const handleOf = (id: string | undefined): SectionHandle | undefined => {
    const target = id === undefined ? undefined : index.get(id);
    return target === undefined ? undefined : sectionHandle(target);
  };
  const parent = handleOf(node.meta.parentId);
  const prev = handleOf(node.meta.prevSiblingId);
  const next = handleOf(node.meta.nextSiblingId);
  const path = sectionPath(node, index);
  const chain = sectionChain(node, index);
  const fullPath = chain.map((n) => plainTitle(n)).join(" > ");
  const breadcrumbTruncated = [parent, prev, next].some((handle, i) => {
    const id = [node.meta.parentId, node.meta.prevSiblingId, node.meta.nextSiblingId][i];
    return handle !== undefined && cpLength(plainTitle(index.get(id!)!)) > CONFIG.sectionMetaTitleChars;
  });
  const metadataTruncated =
    node.children.some((child) => cpLength(child.title) > CONFIG.sectionMetaTitleChars) ||
    breadcrumbTruncated ||
    chain.some((n) => cpLength(plainTitle(n)) > CONFIG.sectionMetaTitleChars) ||
    cpLength(fullPath) > CONFIG.sectionPathMaxChars;
  if (metadataTruncated) {
    notices.push(
      `Section title metadata was truncated with a visible suffix: children, breadcrumb, and section_path components are limited to ${CONFIG.sectionMetaTitleChars} code points each; the full section_path is limited to ${CONFIG.sectionPathMaxChars} code points. Use children or breadcrumb line values to continue`,
    );
  }

  return {
    payload: {
      line_range: node.lineRange,
      section_path: path,
      depth_applied: depth,
      content,
      content_bytes: contentBytes,
      direct_bytes: node.meta.directBytes,
      subtree_bytes: node.sizeBytes,
      truncated,
      remaining_bytes: remainingBytes,
      next_content_offset: nextContentOffset,
      children: childrenWire,
      children_total: childrenWindow.total,
      children_truncated: childrenWindow.truncated,
      children_outline_from_line: childrenWindow.truncated ? node.lineRange[0] : null,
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
 * 文头零散行读取（2026-09-27 裁定①：frontmatter 可搜的配套协议）：首标题前的行不属于任何章节，
 * 但 search 印出的行号必须是有效定位凭据——直接返回该区域原文，不冒充节（section_path
 * 为 null、无面包屑无子节），截断续读复用同一预算机制。
 * 2026-11-27：`section_id: null` 随该字段整体从 wire 移除，这里的"不是章节"语义由 section_path 为 null 承担。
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
  let contentBytes = 0;
  let remainingBytes = 0;
  let nextContentOffset: number | null = null;
  if (contentOffset !== undefined && contentOffset >= full.length) {
    notices.push("Already at the end; no content remains");
  } else {
    const r = truncateAtBudget(full, contentOffset ?? 0, {
      maxBytes: CONFIG.sectionByteBudget,
      maxCodepoints: CONFIG.sectionByteBudgetMaxCodepoints,
    });
    content = r.content;
    truncated = r.truncated;
    contentBytes = r.contentBytes;
    remainingBytes = r.remainingBytes;
    if (truncated) nextContentOffset = (contentOffset ?? 0) + r.deliveredEnd;
  }
  const fullBytes = Buffer.byteLength(full, "utf8");
  return {
    payload: {
      line_range: [1, endLine],
      section_path: null,
      depth_applied: 0,
      content,
      content_bytes: contentBytes,
      // 文头零散行无子节：双重量同值，恒等于该区域整体字节数——与截断/续读窗口无关（2026-10-07
      // 复审 P2-1：曾取 content+remaining 的和，那是"从 offset 起剩余窗口"的值，
      // 续读页会随窗口缩水，与字段语义"全量计量"矛盾）。文头零散行已读入内存，一次计量成本可忽略
      direct_bytes: fullBytes,
      subtree_bytes: fullBytes,
      truncated,
      remaining_bytes: remainingBytes,
      next_content_offset: nextContentOffset,
      children: [],
      children_total: 0,
      children_truncated: false,
      children_outline_from_line: null,
      breadcrumb: { siblings_total: 0 },
    },
    notices,
  };
}
