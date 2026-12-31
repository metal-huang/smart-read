/**
 * StructureParser：使用 remark-parse + mdast 提取标题树、段落与行内区间。
 * 严禁正则解析 Markdown 结构——mdast 天然忽略代码块内的 #，且 position 自带 1-based 行号；
 * 文档头由 remark-frontmatter 识别为 `yaml` 节点跳过，避免手工剥离导致行号整体偏移。
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import type { Heading } from "mdast";
import { CONFIG } from "../config.js";
import type { CodeSpan } from "../types.js";

export interface HeadingDraft {
  level: number;
  titleText: string; // 去行内标记后的纯文本（NFC），用于 slug；wire 的 title 取原文行
  /**
   * 标题节点自身的源文本切片（按 mdast offset 切，含行内标记与 setext 下划线）。
   * 用于同组兄弟重复标题判等，避免行内标记剥离后折成空串且不受 CR-only 行尾行号错位影响。
   */
  rawText: string;
  startLine: number; // 1-based
  children: HeadingDraft[];
}

export interface Span {
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
}

/** 根级块：降级分段的最小单位，标记分隔线以便分组时吸收而不单独成组 */
export interface BlockSpan extends Span {
  thematicBreak: boolean;
  /** 代码块内容的首个非空行（取 mdast code.value，天然不含围栏标记与缩进），作无段落节的 preview 兜底 */
  codeFirstLine?: string;
}

export interface ParseResult {
  headings: HeadingDraft[];
  blocks: BlockSpan[]; // 根级块（段落/列表/代码等），降级分段用
  paragraphs: Span[]; // 根级段落，供 preview、paragraph_map 与评分器衔接度共用
  frontmatter?: Record<string, string>; // 文档头顶层标量键值
  /** 文档头整段原文（不含两侧分隔线） */
  frontmatterRaw?: string;
  /** 文档头块在源文件里的行区间（1-based，含两侧 `---` 围栏）；无 frontmatter（或空块）时为 undefined */
  frontmatterRange?: Span;
  lineCount: number;
  /** 全文代码区间（mdast code 与 inlineCode 节点，按 offset 升序合并），供大纲 tags 判断代码词 */
  codeSpans: CodeSpan[];
  /** 全文非标题内短强调区间（去空白后码点数 ≤ CONFIG.searchTagStrongMaxChars），供大纲 tags 加权 */
  strongSpans: CodeSpan[];
  /** 全文链接/图片目标 URL 与 definition 区间（按 offset 升序合并），供大纲 tags 扣除 URL 噪声 */
  urlSpans: CodeSpan[];
  /** 解码正文的 Unicode 码点数（按码点迭代，非 UTF-16 码元），供 outline 的 file_meta.char_count */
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
