/**
 * 平铺超长节的段落线索菜单（2026-11-18 DESIGN 方案乙）。
 *
 * 触发前提由调用方（router.buildSectionCandidate）判定：本节响应 truncated=true、**无真子节**、且非降级段落组。
 * ParsedDoc 不保留 mdast 树，故段落边界直接复用**文档解析期已得到的根级段落区间**（ParsedDoc.paragraphSpans，
 * 来自 remark-parse 的 `paragraph` 节点）；只对被采样到的少数段落各解析一次小切片取行内信号（strong/link），
 * 首句/词频用原文。这样菜单构造成本与节规模无关，巨型平铺节不会因整节重解析拖慢首跳。绝不正则解析结构。
 *
 * `clue` 是该段原文里**真实存在的逐字片段**（不是语义摘要）：四信号源按优先级取第一个命中，全部 mdast 现成
 * 节点、零 NLP/零新依赖：
 *   ① 段内加粗短语（strong）② 链接锚文本（link）③ 首句 ④ 该段词频 top 词（复用 outlineTags 词级过滤链）。
 * 超 clue 码位上限时按词边界截断（复用 wordTokenizer 的 wordStarts）并可见省略「…（省 N 字）」。
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import { CONFIG } from "../config.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { isWordCandidate, type WordFilterContext } from "../util/text/wordFilter.js";
import { wordStarts, type WordTokenizer } from "../util/text/wordTokenizer.js";
import { cpLength, takeChars } from "../util/text/codePoints.js";
import type { ParagraphMap, ParagraphMapEntry } from "../types.js";

/** remark-parse 复用的最小 mdast 结构面：只读 type/value/children 三样，不引第三方 any */
interface NodeLike {
  type: string;
  value?: string;
  children?: NodeLike[];
}

const parser = unified().use(remarkParse);

/** 句末标点（CJK 三种 + 西文感叹/问号）；西文句点另按「后接空白或结尾」判定，避免切到小数/缩写 */
const SENTENCE_ENDS = new Set(["。", "！", "？", "!", "?"]);

/** 递归收集全部 paragraph 节点（文档序；含列表项、引用块内的段落） */
function collectParagraphs(node: NodeLike, out: NodeLike[]): void {
  if (node.type === "paragraph") out.push(node);
  if (node.children) for (const child of node.children) collectParagraphs(child, out);
}

/** 段落内第一个指定类型的行内节点（文档序）：strong / link 信号取它 */
function findFirstOfType(node: NodeLike, type: string): NodeLike | undefined {
  if (!node.children) return undefined;
  for (const child of node.children) {
    if (child.type === type) return child;
    const nested = findFirstOfType(child, type);
    if (nested) return nested;
  }
  return undefined;
}

/** 行内节点的纯文本拼接（text/inlineCode 取值，其余递归）；取到的串若仍能在原文里逐字命中才算数 */
function inlineText(node: NodeLike): string {
  if (node.value !== undefined && (node.type === "text" || node.type === "inlineCode")) return node.value;
  if (!node.children) return node.value ?? "";
  let out = "";
  for (const child of node.children) out += inlineText(child);
  return out;
}

/** 首句：第一处句末标点之前的片段（去掉句末标点本身）；无句末标点则返回 undefined，落到词频兜底 */
function firstSentence(raw: string): string | undefined {
  const chars = Array.from(raw);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const dotBreak = ch === "." && (chars[i + 1] === undefined || /\s/u.test(chars[i + 1]));
    if (SENTENCE_ENDS.has(ch) || dotBreak) {
      const sentence = chars.slice(0, i).join("").trim();
      return sentence.length > 0 ? sentence : undefined;
    }
  }
  return undefined;
}

/** 均匀采样 k 条并保首尾（k≥条数时全取）；用轮询取整 + 去重递增，保证下标严格递增、末位必是最后一条 */
function sampleEven<T>(items: readonly T[], k: number): T[] {
  if (k >= items.length) return [...items];
  if (k <= 0) return [];
  if (k === 1) return [items[0]];
  const out: T[] = [];
  let last = -1;
  for (let i = 0; i < k; i++) {
    let idx = Math.round((i * (items.length - 1)) / (k - 1));
    if (idx <= last) idx = last + 1;
    if (idx >= items.length) idx = items.length - 1;
    out.push(items[idx]);
    last = idx;
  }
  return out;
}

/**
 * clue 码位封顶：不超上限原样返回；超出则按词边界取前缀（wordStarts 复用的分词器定界，不按字硬切），
 * 尾部可见省略并标省略码位数。词边界都取不到（首个词本身超长）时退化为码位硬切。
 * 返回串的前缀（省略标记之前）始终是源文本的连续片段。
 */
function capClue(text: string, tokenizer: WordTokenizer, maxChars: number): string {
  const total = cpLength(text);
  if (total <= maxChars) return text;
  const prefix = takeChars(text, maxChars);
  const cutUnit = prefix.length;
  // 只需在 cutUnit 范围内找词边界：对前缀分词即可，避免对整段长文本分词（巨型节下逐段全量分词是主要成本）
  const starts = wordStarts(tokenizer, prefix);
  let cut = 0;
  for (const s of starts) if (s > cut && s <= cutUnit) cut = s;
  if (cut === 0) cut = cutUnit;
  const kept = text.slice(0, cut).replace(/\s+$/u, "");
  const omitted = total - cpLength(kept);
  return `${kept}…（省 ${omitted} 字）`;
}

/** 词频 top 词（末位兜底）：复用 outlineTags 的五道词级过滤链；取原大小写子串，保证逐字命中。
 *  逐候选定位并**校验切片小写后与候选词严格相等**——`raw.toLowerCase()` 遇 İ（U+0130 小写展开成 2 码元）
 *  会改变长度，直接按小写下标切片会产出错位碎片；校验不成立就跳到下一候选，保证输出是源段连续且正确的子串。 */
function topWordClue(raw: string, plain: string, tokenizer: WordTokenizer, ctx: WordFilterContext): string | undefined {
  const counts = new Map<string, number>();
  for (const word of tokenizer.words(plain)) {
    if (word.length === 0) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].filter(([term]) => isWordCandidate(term, ctx));
  if (ranked.length === 0) return undefined;
  ranked.sort(
    (a, b) =>
      b[1] - a[1] ||
      (ctx.wordDocFreq?.get(b[0]) ?? 0) - (ctx.wordDocFreq?.get(a[0]) ?? 0) ||
      (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  const lowerRaw = raw.toLowerCase();
  for (const [term] of ranked) {
    const at = lowerRaw.indexOf(term);
    if (at < 0) continue;
    const result = raw.slice(at, at + term.length);
    if (result.toLowerCase() === term) return result;
  }
  return undefined;
}

/** 行内标记字符预判：不含则不可能是 strong/link，可跳过该段解析（纯文本段落占多数，是巨型节的主要成本） */
function hasInlineMarkers(raw: string): boolean {
  return raw.includes("*") || raw.includes("_") || raw.includes("[");
}

/** ① strong / ② link 信号：只解析这一段的小切片取首段节点；无标记或无命中返回 undefined */
function inlineSignalClue(raw: string, request: ParagraphMapRequest): string | undefined {
  if (!hasInlineMarkers(raw)) return undefined;
  const parsed = parser.parse(raw) as unknown as NodeLike;
  const nodes: NodeLike[] = [];
  collectParagraphs(parsed, nodes);
  const node = nodes[0];
  if (!node) return undefined;
  for (const type of ["strong", "link"] as const) {
    const signal = findFirstOfType(node, type);
    if (!signal) continue;
    const text = inlineText(signal).trim();
    if (text.length > 0 && raw.includes(text)) return capClue(text, request.tokenizer, CONFIG.paragraphMapClueMaxChars);
  }
  return undefined;
}

/** ③ 首句：句末标点前的片段，超 clue 上限按词边界可见省略 */
function sentenceClue(raw: string, request: ParagraphMapRequest): string | undefined {
  const sentence = firstSentence(raw);
  return sentence === undefined ? undefined : capClue(sentence, request.tokenizer, CONFIG.paragraphMapClueMaxChars);
}

/** ④ 词频 top 词兜底 */
function wordClue(raw: string, request: ParagraphMapRequest): string | undefined {
  const top = topWordClue(raw, raw, request.tokenizer, request);
  return top === undefined ? undefined : capClue(top, request.tokenizer, CONFIG.paragraphMapClueMaxChars);
}

/** 单段 clue：四信号源按优先级取第一个**能在原文里逐字命中**的候选；全落空则取该段去空白原文兜底 */
function clueFromRaw(raw: string, request: ParagraphMapRequest): string {
  return (
    inlineSignalClue(raw, request) ??
    sentenceClue(raw, request) ??
    wordClue(raw, request) ??
    capClue(raw.trim(), request.tokenizer, CONFIG.paragraphMapClueMaxChars)
  );
}

export interface ParagraphMapRequest extends WordFilterContext {
  tokenizer: WordTokenizer;
  /** 本节直接内容的起止源行号（1-based inclusive；起 = 标题行，止 = directEndLine） */
  startLine: number;
  endLine: number;
}

/** 段落候选：先只算 cheap 的规模信息，clue 惰性到被采样到时才算（避免为未展示的段落付解析/分词成本） */
interface ParagraphCandidate {
  start_line: number;
  size_bytes: number;
  raw: string;
  clue?: string;
}

function toEntry(candidate: ParagraphCandidate, request: ParagraphMapRequest): ParagraphMapEntry {
  candidate.clue ??= clueFromRaw(candidate.raw, request);
  return { start_line: candidate.start_line, size_bytes: candidate.size_bytes, clue: candidate.clue };
}

/** 采样封顶 + 菜单自身字节闸：超限逐级降采样直至 ≤ 上限（k=1 为兜底），sampled 如实反映 */
function fitSamples(candidates: ParagraphCandidate[], request: ParagraphMapRequest): ParagraphMap {
  const total = candidates.length;
  let k = Math.min(CONFIG.paragraphMapMaxSamples, total);
  for (;;) {
    const paragraphs = sampleEven(candidates, k).map((c) => toEntry(c, request));
    const map: ParagraphMap = { total_paragraphs: total, sampled: paragraphs.length, paragraphs };
    if (Buffer.byteLength(JSON.stringify(map), "utf8") <= CONFIG.paragraphMapMaxBytes || k <= 1) return map;
    k--;
  }
}

/**
 * 构造 paragraph_map。返回 undefined 表示本节直接内容范围内没有可成条的段落——
 * 调用方据此不挂字段、不发 notice。
 *
 * 段落边界直接取**文档解析期已得到的根级段落区间**（`ParsedDoc.paragraphSpans`）在本节直接内容范围内的
 * 子集，不再为整节重解析 mdast（巨型平铺节整节重解析会把 section 首跳拖到上百毫秒）；只对被采样到的少数
 * 段落各解析一次小切片取行内信号，成本与节规模无关。段落总数取**最小规模过滤后**的候选数
 * （`total_paragraphs`）；采样先按上限 20 均匀取，再按菜单自身编码字节上限降采样（`sampled` 如实反映）。
 */
export function buildParagraphMap(
  source: string,
  lineStarts: number[],
  request: ParagraphMapRequest,
  paragraphSpans: ReadonlyArray<{ startLine: number; endLine: number }>,
): ParagraphMap | undefined {
  if (request.endLine < request.startLine) return undefined;
  const candidates: ParagraphCandidate[] = [];
  for (const span of paragraphSpans) {
    if (span.startLine < request.startLine || span.endLine > request.endLine) continue;
    const raw = sliceLines(source, lineStarts, span.startLine, span.endLine);
    const sizeBytes = Buffer.byteLength(raw, "utf8");
    if (sizeBytes < CONFIG.paragraphMapMinParagraphBytes) continue;
    candidates.push({ start_line: span.startLine, size_bytes: sizeBytes, raw });
  }
  return candidates.length === 0 ? undefined : fitSamples(candidates, request);
}
