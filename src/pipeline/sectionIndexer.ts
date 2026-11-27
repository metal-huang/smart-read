/**
 * SectionIndexer（设计 §5.1）：稳定 section_id（标题路径 slug + 同名去重后缀）、
 * 行范围、规模字节数、preview。绝不基于数组下标。
 * 降级模式（无标题）：把根级块按预算累加成段落组，chunk-N 编号。
 * chunk id 是**序位型**而非内容定 id（设计 §5.2-4）：组边界取决于前序块的字节累加，
 * 前文改动会让后续组漂移——只承诺"文件不变期间稳定"，文件一改即整体重建（mtime 失效 notice 兜底）。
 */
import { CONFIG } from "../config.js";
import type { ParseResult, Span, HeadingDraft } from "./structureParser.js";
import type { IndexedNode, SectionMeta } from "../types.js";

export type { IndexedNode };

export interface IndexResult {
  roots: IndexedNode[];
  index: Map<string, IndexedNode>;
  /** 结构化提取程度（2026-10-06 裁定 32，原 `mode`）；索引器只产full / paragraphs 两档，`none` 由调用方按"没读到"填 */
  structureLevel: "full" | "paragraphs";
  /** 档位成因（裁定 32，原 `modeReason`） */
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

export function sliceLines(
  source: string,
  lineStarts: number[],
  startLine: number, // 1-based inclusive
  endLine: number, // 1-based inclusive
): string {
  const startOffset = lineStarts[startLine - 1] ?? source.length;
  let endOffset: number;
  if (endLine >= lineStarts.length) {
    endOffset = source.length;
  } else {
    endOffset = lineStarts[endLine] ?? source.length;
    // 去掉末尾换行符（保持拼接可控）
    if (source[endOffset - 1] === "\n") endOffset--;
    if (source[endOffset - 1] === "\r") endOffset--;
  }
  return source.slice(startOffset, endOffset);
}

/** §5.1 slug：NFC → ASCII 小写 → 保留 \p{L}\p{N}_-（含 CJK）→ 其余折叠为单个 - → 去首尾 */
export function slugify(titleText: string): string {
  const slug = titleText
    .normalize("NFC")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "");
  // 2026-10-09 台账 P1-11：slug 由标题派生，不限长时 6000 码位标题带出约 18 KB 的 section_id。
  // 2026-11-27 起该 id 已不出网（wire 上的 `section_id` 移除，见 DESIGN 去掉wire上的section_id），
  // 但内部仍按它键控（tags 键、paragraphMapCache 键），18 KB 的键照样吃内存，故闸值保留。
  // 截断不带标记；同前缀撞名由 assignIds 的「试到空位」去重后缀保唯一。
  const chars = Array.from(slug);
  return chars.length > CONFIG.sectionIdSlugMaxChars ? chars.slice(0, CONFIG.sectionIdSlugMaxChars).join("") : slug;
}

/**
 * 唯一 id 分配（2026-11-22 修撞键）：先试 `base` 本身，被占则依次试 `base-dup2`、`base-dup3`……
 * 直到找到空位。
 *
 * **为什么不是"出现次数直接拼后缀"**：slug 的字符集是 `\p{L}\p{N}_-`，所以**任何**固定后缀格式
 * 都能被某个真标题的 slug 逐字造出来——真标题 `步骤 (2)` 的 slug 就是 `步骤-2`，正好撞上重复组
 * 第 2 个的 `-2`；换成 `-dup2` 也只是把撞法换成真标题 `步骤 dup2`。撞键的后果不是"id 不好看"，
 * 而是 `index.set` 用后者覆盖前者、**把真标题节整个逐出索引**（它的 tags、邻位、children 一起错位，
 * `heading` 定位静默落到别的节）。只有"试到空位为止"才真正保证唯一。
 *
 * 结果仍是确定性的：分配按文档序（前序遍历）进行，同一份文档同一版本每次得到同一套 id。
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
 * 正文首行（裁定 21 追加行的取材）：取该节范围内第一个段落的首行（设计 §6 D4）；
 * 一节里没有段落时（裁定 17）首块是代码块就给代码内容的第一行——围栏标记当摘要只会让
 * Agent 以为响应被截断了。**存整句不截断**：截 40 字放在渲染处（2026-09-24 裁定 22 开工清单第①步）。
 * 一并返回那句话**自己所在的行号**（追加行末尾的 `{N}` 用它，与整节范围各管各的，裁定 21 补④）。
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
  // 只计量「直接内容」（标题行至 directEndLine）；子树规模由 build() 自底向上求和（设计 §3.2-1）。
  // 直接口径同时留档 meta.directBytes（2026-10-06 台账 P1-1：hint 发射判定与 section
  // 响应双重量都要它，sizeBytes 求和后就只剩子树口径了）
  const directText = sliceLines(source, lineStarts, startLine, directEndLine);
  const directBytes = Buffer.byteLength(directText, "utf8");
  // 段落的"标题行"占一行，故正文从它的下一行算起；段落组的假名字「（段落组 N）」不占源行，
  // 正文首行就是本组起始那一行（2026-09-24 裁定 21③ 要求降级列表也带这句时暴露出来的）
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

  // pass 1：分配 id（父路径 slug 连接 + 完整路径同名去重）与同级邻位（E 裁定：只留 prev/next/总数）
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
  /** 已分配的 id 全表（2026-11-22 修撞键）：`allocateId` 靠它试空位，保证任何真标题 slug 都不会被顶掉 */
  const taken = new Set<string>();
  /**
   * 同一父节下同一标题文本的出现次序（2026-11-22 DESIGN §三）：只统计**同一组兄弟**里的同题重复，
   * 第 1 个记 1、第 2 个记 2……判等用的是**标题原文行**（目录上印的就是它，D1 逐字保真），
   * 不用 `HeadingDraft.titleText`——那是剥掉行内标记后的纯文本，`***● 插件***` 这类嵌套强调会被
   * 剥成空串，把一批互不相干的标题折成同一个键（2026-11-22 真实语料实测踩到）。
   * 计数表**每组兄弟各建一份**（在 `assignIds` 内部新建）：跨父节的同名标题不是"同名节"，
   * 真实语料里每道题都挂着 `（1）思路 / （2）我的答案` 这种模板化子标题，串组计数会全给它们编号。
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
      // 唯一性由 allocateId 试空位保证（不再"第 n 次出现就拼 -n"——那会与真标题 slug 撞键）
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
      // D1：title 逐字取原文标题行（setext 取文本行，D2），闭合井号等瑕疵一并保留是有意行为；
      // slug 仍用 mdast 纯文本，两者职责分离（设计 §6）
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
    // 子树规模 = 直接内容 + 各子树 + 每个子树前的拼接换行，与 sectionReader 的 texts.join("\n") 同口径。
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
 * 按文档序累加根级块封组（设计 §5.2-2/3）：累计成本达预算即封组，**绝不在块内部切**（反模式 4）。
 * 单块自身超预算 ⇒ 独占一组，读它走既有 content_offset 续读闭环，无需额外机制。
 * 2026-11-17 双闸：字节与码元任一先撞即封组；两口径的判定收进局部谓词，保持封组主循环低复杂度。
 * 成本用启发式估算（设计 §3.2：解析路径不引入 BPE）；组预算取读预算的一半，吸收启发式的失准方向
 * 与响应包装开销，使正常组一跳读完（取值理由见 IMPL M2.5 C 组）。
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
    // 分隔线不作为分组边界：有进行中的组则吸收；刚封组则并入上一组尾部（免得独占出一组只有 `---` 的空洞）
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
