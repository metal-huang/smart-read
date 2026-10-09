/**
 * 搜索索引与查询管线（DESIGN M4 search §5，裁定 2/3）。
 *
 * 建档单元是**节**：每节拥有的源文件行 = 自己的行区间减去各子节区间
 * （一行的属主是包含它的最深的节——与裁定 20/24"行号落区间取最深一节"同一语义，
 * 父节末尾、子节之间的 trailing 行因此归父节）。首个根标题之前的散行（frontmatter、
 * 导语）没有属主，归入 PREAMBLE 桶：能被搜到，格式化时没有锚点可印。
 *
 * 查询管线（裁定 3 的三层策略）：BM25 打分取正分节、节内找命中行 →
 * 全文档零命中时 fuzzy 兜底（编辑距离扩展词项，整层标 `fuzzy`，不混合打分；
 * 2026-09-27 裁定②起仅 ASCII 词参与扩展，CJK 查询零命中即空）。
 * 索引按文档版本随 ParsedDoc 缓存，文档一改即整体重建（mtime 键控，无需增量）。
 */
import { tokenize, tokenizeForIndex } from "./tokenizer.js";
import { bm25Score, fuzzyExpand } from "./bm25.js";
import { sliceLines } from "../pipeline/sectionIndexer.js";
import { createIcuTokenizer, type WordTokenizer } from "./wordTokenizer.js";
import type { IndexedNode } from "../types.js";

/** 首标题之前那些行的建档桶 id（无对应 section，格式化时没有锚点） */
export const PREAMBLE_DOC_ID = "";

export interface SearchSectionDoc {
  /** section_id；PREAMBLE_DOC_ID 表示首标题前的散行 */
  id: string;
  /** 属主行号（升序） */
  lines: number[];
  /** 词频表（本桶全部行的索引侧 token 计数） */
  tf: Map<string, number>;
  /** 按词切的词频表（大纲 tags 的候选源，DESIGN 20261009 裁定 T1；搜索打分不读它） */
  wordTf: Map<string, number>;
}

export interface SearchIndex {
  docs: SearchSectionDoc[];
  /** 行号 → 属主桶 id */
  lineOwner: Map<number, string>;
  /** 词 → 出现在几个桶里（BM25 的 df；大纲 tags 的功能词过滤同用这份统计——裁定 4"共用索引"） */
  docFreq: Map<string, number>;
  /** wordTf 词表自己的 df（tags 候选的 df 比率过滤，裁定 T5 读这份，与 bigram docFreq 分开记） */
  wordDocFreq: Map<string, number>;
  /** 全文词表（fuzzy 扩展的候选池） */
  vocab: Set<string>;
  /** 可印锚点的节（结构化模式的真标题节；chunk 与 PREAMBLE 不在内）：id → 节点 */
  anchorable: Map<string, IndexedNode>;
  /** 原文与行偏移表（ParsedDoc 那份的引用，随文档版本共生死；命中行取词与渲染取原文都靠它） */
  source: string;
  lineStarts: number[];
}

/**
 * 索引侧分词 = 分词器输出 + CJK run 的组成单字（每字恰好一次，见 tokenizer.tokenizeForIndex）。
 * tokenizer 对长 CJK run 只出双字滑窗，单字查询（"装"）若按原样将永远查无；
 * 补了 unigram 之后单字有真实 tf/df 可打分，且 df 天然高于 bigram、idf 天然更低——
 * "单字查询不如双字精确"由公式本身表达，不用人为调权。
 */
const indexTokens = tokenizeForIndex;

/** 一节拥有的行：自己的区间减去各子节区间（子节区间互不重叠、按文档序排列） */
function ownedLines(node: IndexedNode): number[] {
  const [start, end] = node.lineRange;
  const lines: number[] = [];
  let cursor = start;
  for (const child of node.children) {
    for (let n = cursor; n < child.lineRange[0]; n++) lines.push(n);
    cursor = child.lineRange[1] + 1;
  }
  for (let n = cursor; n <= end; n++) lines.push(n);
  return lines;
}

export function buildSearchIndex(
  roots: IndexedNode[],
  source: string,
  lineStarts: number[],
  /** 词级切词策略（大纲 tags 用，裁定 T2）。缺省 = 内置 ICU；入口按配置解析后传实例 */
  tokenizer: WordTokenizer = createIcuTokenizer(),
): SearchIndex {
  const docs: SearchSectionDoc[] = [];
  const lineOwner = new Map<number, string>();
  const anchorable = new Map<string, IndexedNode>();

  const addDoc = (id: string, lines: number[]): void => {
    const tf = new Map<string, number>();
    const wordTf = new Map<string, number>();
    for (const n of lines) {
      lineOwner.set(n, id);
      const text = sliceLines(source, lineStarts, n, n);
      for (const t of indexTokens(text)) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      for (const w of tokenizer.words(text)) {
        wordTf.set(w, (wordTf.get(w) ?? 0) + 1);
      }
    }
    docs.push({ id, lines, tf, wordTf });
  };

  // 首标题前的散行（无标题文档 = 全文都在这）：可搜索，无锚点
  const firstStart = roots[0]?.lineRange[0] ?? lineStarts.length + 1;
  const preamble: number[] = [];
  for (let n = 1; n < firstStart && n <= lineStarts.length; n++) preamble.push(n);
  if (preamble.length > 0) addDoc(PREAMBLE_DOC_ID, preamble);

  const walk = (nodes: IndexedNode[]): void => {
    for (const node of nodes) {
      addDoc(node.id, ownedLines(node));
      if (!node.meta.isChunk) anchorable.set(node.id, node);
      walk(node.children);
    }
  };
  walk(roots);

  const docFreq = new Map<string, number>();
  const wordDocFreq = new Map<string, number>();
  const vocab = new Set<string>();
  for (const doc of docs) {
    for (const t of doc.tf.keys()) {
      vocab.add(t);
      docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
    }
    for (const w of doc.wordTf.keys()) {
      wordDocFreq.set(w, (wordDocFreq.get(w) ?? 0) + 1);
    }
  }
  return { docs, lineOwner, docFreq, wordDocFreq, vocab, anchorable, source, lineStarts };
}

export interface SearchHit {
  line: number;
  docId: string;
  /** 属主节的 BM25 分（同节命中同分，排序键；不进呈现） */
  score: number;
  /**
   * 命中档位（DESIGN search命中标注分层，裁定 S1/S2）：exact=该行含**全部**查询词；
   * partial=该行只含部分查询词（多词查询才有）；fuzzy=拼写容错兜底层（整层恒标，裁定 3）。
   * 主层每条命中都要求该行切词后确含查询词之一——exact/partial 只表达"命中词齐不齐"，
   * 单词查询的主层命中恒为 exact，即确定性存在性核对的依据。
   */
  method: "exact" | "partial" | "fuzzy";
}

/** 用打分词集扫正分节的属主行，产出行级命中；按（分降序, 行号升序）排序。
 *  layer 只区分主层/兜底：兜底整层恒标 fuzzy（裁定 3 不混合）；主层按行级命中词数分 exact/partial。 */
function collectHits(index: SearchIndex, terms: readonly string[], layer: "bm25" | "fuzzy"): SearchHit[] {
  const termSet = new Set(terms);
  const corpus = { docFreq: index.docFreq, docCount: index.docs.length };
  const hits: SearchHit[] = [];
  for (const doc of index.docs) {
    const score = bm25Score(terms, doc.tf, corpus);
    if (score <= 0) continue;
    for (const n of doc.lines) {
      const lineTokens = new Set(indexTokens(sliceLines(index.source, index.lineStarts, n, n)));
      let matched = 0;
      for (const t of termSet) if (lineTokens.has(t)) matched++;
      if (matched === 0) continue;
      hits.push({
        line: n,
        docId: doc.id,
        score,
        method: layer === "fuzzy" ? "fuzzy" : matched === termSet.size ? "exact" : "partial",
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.line - b.line);
}

/**
 * 对一份已解析文档跑一次搜索。BM25 层有命中即返回；全文档零命中才走 fuzzy 兜底——
 * 两层绝不混合（裁定 3），`method` 让 Agent 自己判断信不信。query 切不出任何词
 * （纯标点/空白）或 fuzzy 也扩展不出词时返回空数组，由调用方走"空命中 + 建议"路径。
 * 回带 `terms` = 本层实际使用的词集（主层=切词去重，兜底层=扩展后词表）：
 * 命中行聚焦取窗的定位词源（2026-10-10）——兜底层命中的行含的是扩展词而非原始查询词，
 * 聚焦必须拿扩展词去行内 indexOf 才找得到命中点。
 */
export function runSearch(index: SearchIndex, query: string): { hits: SearchHit[]; terms: string[] } {
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0) return { hits: [], terms: [] };
  const hits = collectHits(index, queryTerms, "bm25");
  if (hits.length > 0) return { hits, terms: queryTerms };
  const expanded = [...new Set(queryTerms.flatMap((t) => fuzzyExpand(t, index.vocab)))];
  if (expanded.length === 0) return { hits: [], terms: [] };
  return { hits: collectHits(index, expanded, "fuzzy"), terms: expanded };
}
