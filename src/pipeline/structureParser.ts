/**
 * StructureParser（设计 §4.2）：remark-parse + mdast 提取标题树与段落。
 * 严禁正则解析标题——mdast 天然忽略代码块内的 #，且 position 自带 1-based 行号。
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import type { Heading } from "mdast";

export interface HeadingDraft {
  level: number;
  titleText: string; // 去行内标记后的纯文本（NFC）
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
}

export interface ParseResult {
  headings: HeadingDraft[]; // 树（≥2 个标题时使用）
  blocks: BlockSpan[]; // 根级块（段落/列表/代码等），降级分段用
  paragraphs: Span[]; // 根级段落，评分器衔接度用
  lineCount: number;
  sourceText: string;
}

const parser = unified().use(remarkParse);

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

export function parseStructure(source: string): ParseResult {
  const tree = parser.parse(source);

  const flat: Array<{ level: number; text: string; startLine: number }> = [];
  const blocks: BlockSpan[] = [];
  const paragraphs: Span[] = [];

  for (const node of tree.children) {
    const pos = node.position;
    if (!pos) continue;
    if (node.type === "heading") {
      flat.push({ level: node.depth, text: headingText(node), startLine: pos.start.line });
    } else {
      blocks.push({ startLine: pos.start.line, endLine: pos.end.line, thematicBreak: node.type === "thematicBreak" });
      if (node.type === "paragraph") {
        paragraphs.push({ startLine: pos.start.line, endLine: pos.end.line });
      }
    }
  }

  // 平铺 → 树（栈式构建）
  const roots: HeadingDraft[] = [];
  const stack: HeadingDraft[] = [];
  for (const h of flat) {
    const draft: HeadingDraft = { level: h.level, titleText: h.text, startLine: h.startLine, children: [] };
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    if (stack.length > 0) stack[stack.length - 1]!.children.push(draft);
    else roots.push(draft);
    stack.push(draft);
  }

  return {
    headings: roots,
    blocks,
    paragraphs,
    lineCount: source.length === 0 ? 0 : source.split("\n").length,
    sourceText: source,
  };
}
