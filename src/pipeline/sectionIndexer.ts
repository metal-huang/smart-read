/**
 * SectionIndexer：生成稳定内部 section_id（标题路径 slug + 去重后缀）、行范围、规模字节数与首行 preview。
 * 降级模式（无标题）：把根级块按预算累加成段落组（chunk-N），在文件不变期间稳定。
 */
import { CONFIG } from "../config.js";
import { sliceLines } from "../util/text/sliceLines.js";
import type { ParseResult, Span, HeadingDraft } from "./structureParser.js";
import type { IndexedNode, SectionMeta } from "../types.js";

export type { IndexedNode };

export interface IndexResult {
  roots: IndexedNode[];
  index: Map<string, IndexedNode>;
  /** 结构化提取程度：索引器只产 full / paragraphs 两档，none 由调用方按未读到填 */
  structureLevel: "full" | "paragraphs";
  /** 档位成因 */
  structureLevelReason?: string;
}

/** 行号 → 源串偏移（供 O(1) 行切片） */
export function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/** slug 生成：NFC → ASCII 小写 → 保留 \p{L}\p{N}_-（含 CJK）→ 其余折叠为单个 - → 去首尾并限长 */
export function slugify(titleText: string): string {
  const slug = titleText
    .normalize("NFC")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "");
  // 限制内部键长度以控制内存占用；同前缀撞名由 allocateId 试空位保唯一
  const chars = Array.from(slug);
  return chars.length > CONFIG.sectionIdSlugMaxChars ? chars.slice(0, CONFIG.sectionIdSlugMaxChars).join("") : slug;
}

/**
 * 唯一 id 分配：先试 `base`，被占则依次试 `base-dup2`、`base-dup3`…直到找到空位。
 * 试空位可防止固定后缀与真标题 slug 碰撞导致节点被覆盖；按文档前序遍历分配，结果确定。
 */
function allocateId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let n = 2;
  while (taken.has(`${base}-dup${n}`)) n++;
  const candidate = `${base}-dup${n}`;
  taken.add(candidate);
  return candidate;
}

interface FlatEntry {
  draft: HeadingDraft;
  level: number;
  startLine: number;
  subtreeEndLine: number; // 1-based inclusive；无后续闭合标题时为文档末行
  directEndLine: number; // 直接内容结束行；有子节时为首个子标题前一行
}

/** 文档序平铺 + 范围计算（draft 引用精确对应，重复标题不出错） */
function collectFlat(parse: ParseResult): FlatEntry[] {
  const flat0: Array<{ draft: HeadingDraft; level: number; startLine: number }> = [];
  const walk = (nodes: HeadingDraft[]): void => {
    for (const h of nodes) {
      flat0.push({ draft: h, level: h.level, startLine: h.startLine });
      walk(h.children);
    }
  };
  walk(parse.headings);

  return flat0.map((h, i) => {
    let subtreeEnd = parse.lineCount;
    let directEnd = parse.lineCount;
    if (i + 1 < flat0.length) {
      const next = flat0[i + 1];
      directEnd = next.startLine - 1;
      for (let j = i + 1; j < flat0.length; j++) {
        if (flat0[j].level <= h.level) {
          subtreeEnd = flat0[j].startLine - 1;
          break;
        }
      }
    }
    return { ...h, subtreeEndLine: subtreeEnd, directEndLine: directEnd };
  });
}

/** 在 [from, to] 里找第一行 trim 后等于 text 的行号；找不到则返回 from */
function locateLine(source: string, lineStarts: number[], span: Span, text: string): number {
  for (let n = span.startLine; n <= span.endLine; n++) {
    if (sliceLines(source, lineStarts, n, n).trim() === text) return n;
  }
  return span.startLine;
}

/**
 * 正文首行取材：优先取本节首个段落首行；无段落且首块为代码块时取代码首行（避开围栏标记）；
 * 否则回退首个非空行。索引期存整句不截断（截断在渲染期），一并返回该句真实源行号。
 */
function pickPreview(
  parse: ParseResult,
  lineStarts: number[],
  bodyStart: number,
  directEndLine: number,
): { text: string; line: number } {
  const source = parse.sourceText;
  const firstParagraph = parse.paragraphs.find((p) => p.startLine >= bodyStart && p.endLine <= directEndLine);
  if (firstParagraph) {
    const at = firstParagraph.startLine;
    return { text: sliceLines(source, lineStarts, at, at).trim(), line: at };
  }
  const firstBlock = parse.blocks.find((b) => b.startLine >= bodyStart && b.endLine <= directEndLine);
  const code = firstBlock?.codeFirstLine;
  if (firstBlock && code !== undefined) {
    return { text: code, line: locateLine(source, lineStarts, firstBlock, code) };
  }
  const bodyLines = sliceLines(source, lineStarts, bodyStart, directEndLine).split("\n");
  const i = bodyLines.findIndex((l) => l.trim().length > 0);
  return i === -1 ? { text: "", line: bodyStart } : { text: bodyLines[i].trim(), line: bodyStart + i };
}

function makeNode(
  id: string,
  title: string,
  level: number,
  startLine: number,
  endLine: number,
  directEndLine: number,
  lineStarts: number[],
  parse: ParseResult,
  meta: Omit<SectionMeta, "directEndLine" | "directBytes">,
): IndexedNode {
  const source = parse.sourceText;
  // 先计量直接内容（标题行至 directEndLine），子树规模由 build() 自底向上汇总；直接字节同时留存 meta.directBytes
  const directText = sliceLines(source, lineStarts, startLine, directEndLine);
  const directBytes = Buffer.byteLength(directText, "utf8");
  // 普通节正文从标题行下一行算起；段落组伪标题不占源行，正文从本组起始行算起
  const bodyStart = Math.min(meta.isChunk ? startLine : startLine + 1, directEndLine);
  const preview = pickPreview(parse, lineStarts, bodyStart, directEndLine);
  return {
    id,
    title,
    level,
    lineRange: [startLine, endLine],
    sizeBytes: directBytes,
    preview: preview.text,
    previewLine: preview.line,
    children: [],
    meta: { ...meta, directEndLine, directBytes },
  };
}

export function indexSections(parse: ParseResult): IndexResult {
  const lineStarts = buildLineStarts(parse.sourceText);

  if (parse.headings.length === 0) {
    return indexAsChunks(parse, lineStarts);
  }

  const flat = collectFlat(parse);
  const flatByDraft = new Map<HeadingDraft, FlatEntry>(flat.map((f) => [f.draft, f]));

  // pass 1：分配 id（父路径 slug 连接 + 唯一后缀）与同级邻位（只留 prev/next/总数）
  const info = new Map<
    HeadingDraft,
    {
      id: string;
      parentId?: string;
      prevSiblingId?: string;
      nextSiblingId?: string;
      siblingsTotal: number;
      titleOrdinal: number;
    }
  >();
  /** 已分配的 id 全表，供 allocateId 试空位防碰撞 */
  const taken = new Set<string>();
  /**
   * 同一父节下同一标题原文行的出现次序（每组兄弟独立计数，不跨父节串组）。
   * 按标题原文行判等，避免剥掉行内标记后不同标题折成相同空键。
   */
  const assignIds = (nodes: HeadingDraft[], parentPath: string | null, parentId?: string): void => {
    const ordinals = new Map<string, number>();
    // 先算本组所有 id（邻位需要完整组的文档序）
    const group = nodes.map((h) => {
      const own = slugify(h.titleText);
      const fullPath = parentPath === null ? own : `${parentPath}--${own}`;
      const printed = h.rawText.trimEnd();
      const ordinal = (ordinals.get(printed) ?? 0) + 1;
      ordinals.set(printed, ordinal);
      return { draft: h, id: allocateId(`s-${fullPath}`, taken), titleOrdinal: ordinal };
    });
    const groupIds = group.map((g) => g.id);
    group.forEach((g, i) => {
      info.set(g.draft, {
        id: g.id,
        parentId,
        prevSiblingId: groupIds[i - 1],
        nextSiblingId: groupIds[i + 1],
        siblingsTotal: groupIds.length - 1,
        titleOrdinal: g.titleOrdinal,
      });
      const childPath =
        parentPath === null ? slugify(g.draft.titleText) : `${parentPath}--${slugify(g.draft.titleText)}`;
      assignIds(g.draft.children, childPath, g.id);
    });
  };
  assignIds(parse.headings, null);

  // pass 2：自底向上装配节点
  const index = new Map<string, IndexedNode>();
  const build = (draft: HeadingDraft): IndexedNode => {
    const meta = info.get(draft)!;
    const f = flatByDraft.get(draft)!;
    const node = makeNode(
      meta.id,
      // title 逐字保留源标题行（setext 取文本行），slug 另用 mdast 纯文本
      sliceLines(parse.sourceText, lineStarts, draft.startLine, draft.startLine),
      draft.level,
      draft.startLine,
      f.subtreeEndLine,
      f.directEndLine,
      lineStarts,
      parse,
      {
        parentId: meta.parentId,
        prevSiblingId: meta.prevSiblingId,
        nextSiblingId: meta.nextSiblingId,
        siblingsTotal: meta.siblingsTotal,
        titleOrdinal: meta.titleOrdinal,
      },
    );
    node.children = draft.children.map(build);
    // 子树规模 = 直接内容 + 各子树 + 每个子树前的拼接换行，与 sectionReader 的 texts.join("\n") 同口径
    node.sizeBytes += node.children.reduce((sum, c) => sum + c.sizeBytes + 1, 0);
    index.set(meta.id, node);
    return node;
  };
  const roots = parse.headings.map(build);

  return { roots, index, structureLevel: "full" };
}

function indexAsChunks(parse: ParseResult, lineStarts: number[]): IndexResult {
  const index = new Map<string, IndexedNode>();
  const roots: IndexedNode[] = [];
  const spans: Span[] =
    parse.blocks.length > 0
      ? groupBlocks(parse, lineStarts)
      : parse.lineCount > 0
        ? [{ startLine: 1, endLine: parse.lineCount }]
        : [];

  const ids = spans.map((_, i) => `chunk-${i + 1}`);
  spans.forEach((span, i) => {
    const id = ids[i];
    const node = makeNode(
      id,
      `(Paragraph group ${i + 1})`,
      0,
      span.startLine,
      span.endLine,
      span.endLine,
      lineStarts,
      parse,
      {
        prevSiblingId: ids[i - 1],
        nextSiblingId: ids[i + 1],
        siblingsTotal: ids.length - 1,
        isChunk: true,
      },
    );
    node.children = [];
    index.set(id, node);
    roots.push(node);
  });

  return {
    roots,
    index,
    structureLevel: "paragraphs",
    structureLevelReason: "No heading structure detected; content is grouped by paragraphs",
  };
}

/**
 * 按文档序累加根级块封组：字节或码元任一先撞预算即封组，绝不在块内部切分。
 * 单块自身超预算时独占一组，读取时走常规 content_offset 续读闭环。
 */
function groupBlocks(parse: ParseResult, lineStarts: number[]): Span[] {
  const groups: Span[] = [];
  let start = -1; // -1 = 无进行中的组
  let end = 0;
  let cost = 0; // 组累计字节
  let cpCost = 0; // 组累计码点
  const byteCap = CONFIG.degradedChunkByteBudget;
  const cpCap = CONFIG.degradedChunkByteBudgetMaxCodepoints;
  const close = (): void => {
    if (start !== -1) groups.push({ startLine: start, endLine: end });
    start = -1;
    cost = 0;
    cpCost = 0;
  };
  /** 当前组累计 + 新块是否仍装得下双闸（字节与码元任一将越线即装不下） */
  const stillFits = (blockCost: number, blockCp: number): boolean =>
    cost + blockCost <= byteCap && cpCost + blockCp <= cpCap;
  /** 单块自身是否已超任一闸（超则独占一组） */
  const oversized = (blockCost: number, blockCp: number): boolean => blockCost >= byteCap || blockCp >= cpCap;
  const absorbBreak = (block: ParseResult["blocks"][number]): void => {
    // 分隔线不作为分组边界：有进行中的组则吸收；刚封组则并入上一组尾部，避免产生空洞组
    if (start === -1 && groups.length > 0) groups[groups.length - 1].endLine = block.endLine;
    else {
      if (start === -1) start = block.startLine;
      end = Math.max(end, block.endLine);
    }
  };

  for (const block of parse.blocks) {
    if (block.thematicBreak) {
      absorbBreak(block);
      continue;
    }
    const blockText = sliceLines(parse.sourceText, lineStarts, block.startLine, block.endLine);
    const blockCost = Buffer.byteLength(blockText, "utf8");
    const blockCp = Array.from(blockText).length;
    if (start !== -1 && !stillFits(blockCost, blockCp)) close();
    if (start === -1) start = block.startLine;
    end = Math.max(end, block.endLine);
    cost += blockCost;
    cpCost += blockCp;
    if (oversized(blockCost, blockCp)) close(); // 超任一预算块独占一组
  }
  close();
  return groups;
}
