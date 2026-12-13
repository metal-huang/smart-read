/**
 * StructureParser（设计 §4.2）：remark-parse + mdast 提取标题树与段落。
 * 严禁正则解析标题——mdast 天然忽略代码块内的 #，且 position 自带 1-based 行号。
 * 文档头由 remark-frontmatter 识别成 `yaml` 节点后跳过（设计 §6.1）：手工剥离前置元数据会
 * 让所有行号整体错位，破坏 line_range 与续读闭环；插件产出的节点自带 position，天然对齐。
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import type { Heading } from "mdast";
import { CONFIG } from "../config.js";
import type { CodeSpan } from "../types.js";

export interface HeadingDraft {
  level: number;
  titleText: string; // 去行内标记后的纯文本（NFC），只服务 slug；wire 的 title 取原文行（设计 §6 D1）
  /**
   * 该标题节点自己的源文本切片（mdast 的 offset 起止，含行内标记与 setext 下划线行）。
   * 2026-11-22 用它做「同一标题文本」的判等键：`titleText` 剥掉行内标记后，`***● 插件***` 这类
   * 嵌套强调会变成空串，一批互不相干的标题因此折成同一个键；而按 offset 切片与行号口径无关，
   * 不受 CR-only 行尾那类行号错位影响。
   */
  rawText: string;
  startLine: number; // 1-based
  children: HeadingDraft[];
}

export interface Span {
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
}

/** 根级块：降级分段的最小单位，分隔线须被识别出来（它不成组，设计 §5.2-3） */
export interface BlockSpan extends Span {
  thematicBreak: boolean;
  /**
   * 代码块内容的第一个非空行（设计 §6 D4 的 preview 兜底，2026-09-22 裁定）。
   * 取 mdast 的 code 节点 value 而非源行：value 天然不含围栏标记与缩进，
   * 所以"整节只有代码"时 preview 给的是真实内容，不必猜哪行是围栏。
   */
  codeFirstLine?: string;
}

// `CodeSpan`（代码区间：UTF-16 码元偏移，左闭右开；2026-11-22 DESIGN §四）2026-11-28 形状下沉到
// `types.ts`——它是 `SearchIndex.codeSpans` 的元素类型，留在这里会让最底层的类型模块反过来依赖 pipeline。
// 本文件仍产出它（`ParseResult.codeSpans`），因此保留这条 import。

export interface ParseResult {
  headings: HeadingDraft[]; // 树（≥2 个标题时使用）
  blocks: BlockSpan[]; // 根级块（段落/列表/代码等），降级分段用
  paragraphs: Span[]; // 根级段落，preview（§6 D4）与评分器衔接度共用
  frontmatter?: Record<string, string>; // 文档头顶层标量键值（§6.1 可选增量）
  /** 文档头整段原文（不含两侧分隔线）：开发者 2026-09-22 裁定连原文一起给，出口在 router */
  frontmatterRaw?: string;
  /**
   * 文档头块在源文件里的行区间（1-based，含两侧 `---` 围栏）：取 remark-frontmatter 的 yaml 节点
   * position。DESIGN 20261116_search命中区域标注 §五 用它在 search 命中渲染里判 `[frontmatter]` 归属。
   * 无 frontmatter（或空块）时为 undefined。
   */
  frontmatterRange?: Span;
  lineCount: number;
  /**
   * 全文代码区间（2026-11-22 DESIGN 高重复标题文档适配 §四）：mdast 的 code 与 inlineCode 节点，
   * 按 offset 升序、已合并相邻/重叠段。tags 的代码块词判据按它算「落在代码里的出现次数」。
   * 只收真代码：HTML 块、表格、链接标题等不算。
   */
  codeSpans: CodeSpan[];
  /**
   * 全文短强调区间（2026-12-13）：mdast 非标题内的短 `strong` 节点（去空白后码点数 ≤ CONFIG.searchTagStrongMaxChars），
   * 按 offset 升序、已合并。供大纲 tags 给作者主动强调的短概念加权，跳过整句加粗。
   */
  strongSpans: CodeSpan[];
  /**
   * 全文链接/图片目标 URL 区间（2026-12-13）：mdast `link`/`image` 的目标地址部分与 `definition` 节点，
   * 按 offset 升序、已合并。供大纲 tags 扣除链接目标里的域名、路径哈希与 query 参数，保留可见链接文本。
   */
  urlSpans: CodeSpan[];
  /**
   * 解码正文的 Unicode 码点数（`for...of` 计，非 UTF-16 码元）：DESIGN 20261121 outline 的
   * `file_meta.char_count` 用它。解析期算一次，随 ParsedDoc 缓存，避免每次 outline 重扫。
   */
  charCount: number;
  sourceText: string;
}

/** Unicode 码点数：`for...of` 按码点迭代，代理对（emoji 等）记 1 而非 2，与 `source.length` 的码元计数不同 */
function countCodePoints(text: string): number {
  let n = 0;
  // 只累计迭代次数，码点值本身不用；for...of 每次产出一个完整码点（代理对作为一个）
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 迭代变量只用于驱动计数，值不参与
  for (const _cp of text) n++;
  return n;
}

const parser = unified().use(remarkParse).use(remarkFrontmatter, ["yaml"]);

type AstNode = {
  type: string;
  value?: unknown;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: unknown[];
};

/** 递归提取 mdast 子树纯文本（用于判断 strong 节点码点长度） */
function inlinePlainText(node: AstNode): string {
  if (typeof node.value === "string") return node.value;
  if (!Array.isArray(node.children)) return "";
  return (node.children as AstNode[]).map(inlinePlainText).join("");
}

/** 合法 offset 区间推入列表 */
function pushNodeSpan(node: AstNode, out: CodeSpan[]): void {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start === "number" && typeof end === "number" && end > start) out.push({ start, end });
}

interface CollectedSpans {
  code: CodeSpan[];
  strong: CodeSpan[];
  url: CodeSpan[];
}

/** 节点起止 offset（缺 position 或零宽返回 undefined） */
function nodeBounds(node: AstNode): CodeSpan | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === "number" && typeof end === "number" && end > start ? { start, end } : undefined;
}

/** 收集 mdast link 节点的 `(url)` 目标区间（空链接收集整段，非空保留可见链接文本） */
function collectLinkUrlSpan(node: AstNode, bounds: CodeSpan, out: CodeSpan[]): void {
  const children = (node.children ?? []) as AstNode[];
  if (children.length === 0) {
    out.push(bounds);
    return;
  }
  const lastEnd = children[children.length - 1]?.position?.end.offset;
  if (typeof lastEnd === "number" && lastEnd < bounds.end) out.push({ start: lastEnd, end: bounds.end });
}

/** 收集 mdast link/image 目标地址与 definition 区间（仅排除 URL 目标，保留可见链接文本） */
function collectUrlSpan(node: AstNode, source: string, out: CodeSpan[]): void {
  const bounds = nodeBounds(node);
  if (!bounds) return;
  if (node.type === "definition") {
    out.push(bounds);
  } else if (node.type === "image") {
    const sep = source.indexOf("](", bounds.start);
    if (sep >= bounds.start && sep < bounds.end) out.push({ start: sep, end: bounds.end });
  } else {
    collectLinkUrlSpan(node, bounds, out);
  }
}

/** 单节点区间归类（与遍历分离，控制圈复杂度） */
function classifyNodeSpan(node: AstNode, source: string, out: CollectedSpans, insideHeading: boolean): void {
  if (node.type === "code" || node.type === "inlineCode") {
    pushNodeSpan(node, out.code);
  } else if (!insideHeading && node.type === "strong") {
    if (countCodePoints(inlinePlainText(node).trim()) <= CONFIG.searchTagStrongMaxChars) {
      pushNodeSpan(node, out.strong);
    }
  } else if (node.type === "link" || node.type === "image" || node.type === "definition") {
    collectUrlSpan(node, source, out.url);
  }
}

/**
 * 单趟递归收集 mdast 区间（按 position offset，不用行号，防 CR-only 行尾错位）：
 * - `code` / `inlineCode` → `code`（含两侧围栏或反引号）
 * - 非标题内的短 `strong`（码点数 ≤ CONFIG.searchTagStrongMaxChars）→ `strong`
 * - `link`/`image` 目标 URL 与 `definition` → `url`
 */
function collectSpans(node: AstNode, source: string, out: CollectedSpans, inHeading = false): void {
  const insideHeading = inHeading || node.type === "heading";
  classifyNodeSpan(node, source, out, insideHeading);
  for (const child of (node.children ?? []) as AstNode[]) collectSpans(child, source, out, insideHeading);
}

/** 排序并合并相邻/重叠区间：判据只关心"某位置是否落在代码里"，合并后二分一次就够 */
function mergeSpans(spans: CodeSpan[]): CodeSpan[] {
  if (spans.length < 2) return spans;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: CodeSpan[] = [{ ...sorted[0] }];
  for (const span of sorted.slice(1)) {
    const last = out[out.length - 1];
    if (span.start <= last.end) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

/** 文档头只取顶层 `key: value` 标量：嵌套结构/列表/锚点要真 YAML 解析器，而这里只给 Agent 判断相关性 */
function readFrontmatter(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w.-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2];
    if (value.length > 0 && value !== "|" && value !== ">") {
      out[m[1]] = value.replace(/^['"]|['"]$/g, "");
    }
    if (Object.keys(out).length >= 20) break;
  }
  return out;
}

function headingText(node: Heading): string {
  let text = "";
  for (const child of node.children) {
    if (child.type === "text" || child.type === "inlineCode") {
      text += child.value;
    } else if ("children" in child) {
      // 行内标记（强调/链接等）取其文本
      for (const inner of child.children as Array<{ type: string; value?: string }>) {
        if (typeof inner.value === "string") text += inner.value;
      }
    }
  }
  return text.normalize("NFC");
}

/** 第一个非空行（去缩进/去行尾空白），代码块 preview 用它取真实内容而非围栏标记 */
function firstMeaningfulLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}

export function parseStructure(source: string): ParseResult {
  const tree = parser.parse(source);

  const flat: Array<{ level: number; text: string; raw: string; startLine: number }> = [];
  const blocks: BlockSpan[] = [];
  const paragraphs: Span[] = [];
  const spans: CollectedSpans = { code: [], strong: [], url: [] };
  let frontmatter: Record<string, string> | undefined;
  let frontmatterRaw: string | undefined;
  let frontmatterRange: Span | undefined;

  collectSpans(tree, source, spans);

  for (const node of tree.children) {
    const pos = node.position;
    if (!pos) continue;
    if (node.type === "heading") {
      // offset 切片取该标题节点自己的源文本（含行内标记）：判等键，见 HeadingDraft.rawText
      const raw = source.slice(pos.start.offset ?? 0, pos.end.offset ?? 0);
      flat.push({ level: node.depth, text: headingText(node), raw, startLine: pos.start.line });
    } else if (node.type === "yaml") {
      const raw = (node as { value: string }).value;
      frontmatter = readFrontmatter(raw);
      frontmatterRaw = raw;
      // yaml 节点 position 覆盖两侧 `---` 围栏（实测 start=1、end=闭合围栏行），正是「frontmatter 块」的完整区间
      frontmatterRange = { startLine: pos.start.line, endLine: pos.end.line };
    } else {
      blocks.push({
        startLine: pos.start.line,
        endLine: pos.end.line,
        thematicBreak: node.type === "thematicBreak",
        ...(node.type === "code" ? { codeFirstLine: firstMeaningfulLine((node as { value: string }).value) } : {}),
      });
      if (node.type === "paragraph") {
        paragraphs.push({ startLine: pos.start.line, endLine: pos.end.line });
      }
    }
  }

  // 平铺 → 树（栈式构建）
  const roots: HeadingDraft[] = [];
  const stack: HeadingDraft[] = [];
  for (const h of flat) {
    const draft: HeadingDraft = {
      level: h.level,
      titleText: h.text,
      rawText: h.raw,
      startLine: h.startLine,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) stack.pop();
    if (stack.length > 0) stack[stack.length - 1].children.push(draft);
    else roots.push(draft);
    stack.push(draft);
  }

  return {
    headings: roots,
    blocks,
    paragraphs,
    // 代码、短强调与链接目标区间：整棵树单趟递归收集，按 offset 排序合并
    codeSpans: mergeSpans(spans.code),
    strongSpans: mergeSpans(spans.strong),
    urlSpans: mergeSpans(spans.url),
    ...(frontmatter && Object.keys(frontmatter).length > 0 ? { frontmatter } : {}),
    ...(frontmatterRaw && frontmatterRaw.trim().length > 0 ? { frontmatterRaw } : {}),
    // 空块（`---\n---`）无内容可命中，只在整个块有实际原文时才记录区间，避免误报 [frontmatter]
    ...(frontmatterRange && frontmatterRaw && frontmatterRaw.trim().length > 0 ? { frontmatterRange } : {}),
    lineCount: source.length === 0 ? 0 : source.split("\n").length,
    charCount: countCodePoints(source),
    sourceText: source,
  };
}
