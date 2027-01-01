/**
 * 搜索索引与查询管线。
 *
 * 建档单元是节：每节拥有的源文件行 = 自身区间减去各子节区间（每行归属包含它的最深节）。
 * 首个根标题之前的散行（frontmatter、导语）归入 PREAMBLE 桶（可搜索，无章节锚点）。
 *
 * 查询管线：
 * - 普通词查询（无语法符号）：BM25 召回正分节并在行级匹配；全文档零命中时用 ASCII 编辑距离 fuzzy 兜底（两层不混合）。
 * - 语法词查询（含 `-`/`+`/`field:`/转义/引号）：沿用节级 BM25 打分，在候选行上按 required/excluded/field 过滤（不走 fuzzy）。
 * - 正则模式（`/pattern/flags`）：逐行 test，不走词集与 fuzzy。
 * `rank="structure"` 为可选排序：term 模式在 BM25 上加结构奖励，正则模式按节深度浅→深再行号。
 */
import { CONFIG } from "../config.js";
import { tokenize, tokenizeForIndex, tokenizePreservingCase } from "./tokenizer.js";
import { bm25Score, fuzzyExpand } from "./bm25.js";
import { sliceLines } from "../util/text/sliceLines.js";
import { createIcuTokenizer, type WordTokenizer } from "../util/text/wordTokenizer.js";
import { parseQuerySyntax, type QueryField, type TermClause, type TermQuerySpec } from "./querySyntax.js";
import type { CodeSpan, IndexedNode, SearchIndex, SearchRank, SearchSectionDoc } from "../types.js";

/** 首标题之前散行的建档桶 id（无对应 section，格式化时无锚点） */
export const PREAMBLE_DOC_ID = "";

/**
 * 索引侧分词 = 分词器输出 + CJK run 组成单字（见 tokenizer.tokenizeForIndex），
 * 使单字查询有真实 tf/df 可打分，且 df 天然高于 bigram、idf 更低。
 */
const indexTokens = tokenizeForIndex;

/** 一节拥有的行：自身区间减去各子节区间（子节区间互不重叠、按文档序排列） */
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

export interface SearchIndexOptions {
  /** 词级切词策略（大纲 tags 用）；缺省使用内置 ICU */
  tokenizer?: WordTokenizer;
  /** 全文代码区间（供大纲 tags 判断代码词）；缺省为空 */
  codeSpans?: readonly CodeSpan[];
  /** 全文短强调区间（供大纲 tags 短强调加权）；缺省为空 */
  strongSpans?: readonly CodeSpan[];
  /** 全文链接/图片目标 URL 区间（供大纲 tags 扣除链接目标噪声）；缺省为空 */
  urlSpans?: readonly CodeSpan[];
  /** true 时仅构建属主行与锚点骨架，跳过词表与 ICU 分词，由消费方按需填充 */
  lazy?: boolean;
}

/** 按需填充检索词表（各节 `tf`、全文 `docFreq` 与 `vocab`）；已就绪或手造桩对象时幂等无开销 */
export function ensureSearchTerms(index: SearchIndex): void {
  if (index.searchTermsReady !== false) return;
  index.docFreq.clear();
  index.vocab.clear();
  for (const doc of index.docs) {
    doc.tf.clear();
    for (const n of doc.lines) {
      const text = sliceLines(index.source, index.lineStarts, n, n);
      for (const t of indexTokens(text)) {
        doc.tf.set(t, (doc.tf.get(t) ?? 0) + 1);
      }
    }
    for (const t of doc.tf.keys()) {
      index.vocab.add(t);
      index.docFreq.set(t, (index.docFreq.get(t) ?? 0) + 1);
    }
  }
  index.searchTermsReady = true;
}

/** 按需填充词级词频表（各节 `wordTf` 与全文 `wordDocFreq`）；按节聚合切词以收敛原生分词调用次数 */
export function ensureWordTerms(index: SearchIndex, tokenizer: WordTokenizer = createIcuTokenizer()): void {
  if (index.wordTermsReady !== false) return;
  index.wordDocFreq.clear();
  for (const doc of index.docs) {
    doc.wordTf.clear();
    if (doc.lines.length > 0) {
      const text = doc.lines.map((n) => sliceLines(index.source, index.lineStarts, n, n)).join("\n");
      for (const w of tokenizer.words(text)) {
        doc.wordTf.set(w, (doc.wordTf.get(w) ?? 0) + 1);
      }
    }
    for (const w of doc.wordTf.keys()) {
      index.wordDocFreq.set(w, (index.wordDocFreq.get(w) ?? 0) + 1);
    }
  }
  index.wordTermsReady = true;
}

export function buildSearchIndex(
  roots: IndexedNode[],
  source: string,
  lineStarts: number[],
  opts: SearchIndexOptions = {},
): SearchIndex {
  const docs: SearchSectionDoc[] = [];
  const lineOwner = new Map<number, string>();
  const anchorable = new Map<string, IndexedNode>();
  const titleLineDepth = new Map<number, number>();
  const depthByDocId = new Map<string, number>();

  const addDoc = (id: string, lines: number[]): void => {
    for (const n of lines) lineOwner.set(n, id);
    docs.push({ id, lines, tf: new Map(), wordTf: new Map() });
  };

  // 首标题前的散行（无标题文档 = 全文都在此）：可搜索，无锚点
  const firstStart = roots[0]?.lineRange[0] ?? lineStarts.length + 1;
  const preamble: number[] = [];
  for (let n = 1; n < firstStart && n <= lineStarts.length; n++) preamble.push(n);
  if (preamble.length > 0) {
    addDoc(PREAMBLE_DOC_ID, preamble);
    depthByDocId.set(PREAMBLE_DOC_ID, 0);
  }

  const walk = (nodes: IndexedNode[], depth: number): void => {
    for (const node of nodes) {
      addDoc(node.id, ownedLines(node));
      depthByDocId.set(node.id, depth);
      if (!node.meta.isChunk) {
        anchorable.set(node.id, node);
        titleLineDepth.set(node.lineRange[0], depth);
      }
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 1);

  const index: SearchIndex = {
    docs,
    lineOwner,
    docFreq: new Map(),
    wordDocFreq: new Map(),
    vocab: new Set(),
    anchorable,
    titleLineDepth,
    depthByDocId,
    source,
    lineStarts,
    codeSpans: [...(opts.codeSpans ?? [])],
    strongSpans: [...(opts.strongSpans ?? [])],
    urlSpans: [...(opts.urlSpans ?? [])],
    searchTermsReady: false,
    wordTermsReady: false,
  };
  if (!opts.lazy) {
    ensureSearchTerms(index);
    ensureWordTerms(index, opts.tokenizer);
  }
  return index;
}

export interface SearchHit {
  line: number;
  docId: string;
  /** 排序分（bm25 模式为属主节 BM25 分，structure 模式逐行加结构奖励；不进呈现） */
  score: number;
  /**
   * 命中档位：exact = 该行含全部查询词；partial = 仅含部分查询词；
   * fuzzy = 拼写容错兜底层命中；regex = 正则模式命中。
   */
  method: "exact" | "partial" | "fuzzy" | "regex";
}

/** 命中档位：兜底层恒标 fuzzy；主层按行级命中词数分 exact/partial */
function hitMethod(layer: "bm25" | "fuzzy", matched: number, total: number): SearchHit["method"] {
  if (layer === "fuzzy") return "fuzzy";
  return matched === total ? "exact" : "partial";
}

/** 命中排序：分降序，同分按行号升序 */
const byScoreThenLine = (a: SearchHit, b: SearchHit): number => b.score - a.score || a.line - b.line;

/**
 * 结构奖励：title 行加 `titleBonus / 节深度`（越浅越高），frontmatter 行加 `tagBonus`，body 行不加。
 * 仅在 `rank="structure"` 时调用。
 */
function structureBonus(index: SearchIndex, line: number): number {
  const depth = index.titleLineDepth.get(line);
  if (depth !== undefined) return CONFIG.searchRankTitleBonus / depth;
  const fm = index.frontmatterRange;
  if (fm !== undefined && line >= fm.startLine && line <= fm.endLine) return CONFIG.searchRankTagBonus;
  return 0;
}

/** 一行按位置归属：frontmatter 块内为 tag，真标题行为 title，其余为 body */
function lineFieldOf(index: SearchIndex, line: number): QueryField {
  const fm = index.frontmatterRange;
  if (fm !== undefined && line >= fm.startLine && line <= fm.endLine) return "tag";
  return index.titleLineDepth.has(line) ? "title" : "body";
}

interface CollectOpts {
  terms: readonly string[];
  layer: "bm25" | "fuzzy";
  caseSensitive: boolean;
  rank: SearchRank;
}

/**
 * 用打分词集扫描正分节的属主行，产出行级命中并按（分降序, 行号升序）排序。
 * caseSensitive 为 true 时行级判定改用保留大小写的切词；rank 为 structure 时逐行加结构奖励。
 */
function collectHits(index: SearchIndex, opts: CollectOpts): SearchHit[] {
  const { terms, layer, caseSensitive, rank } = opts;
  const termSet = new Set(terms);
  // 候选打分恒走小写 tf（小写是大写的超集，不会漏候选）；行级判定按 caseSensitive 决定是否保留大小写
  const scoreTerms = caseSensitive ? terms.map((t) => t.toLowerCase()) : terms;
  const lineTokensOf: (text: string) => string[] = caseSensitive
    ? (text) => tokenizePreservingCase(text, true)
    : indexTokens;
  const corpus = { docFreq: index.docFreq, docCount: index.docs.length };
  const hits: SearchHit[] = [];
  for (const doc of index.docs) {
    const baseScore = bm25Score(scoreTerms, doc.tf, corpus);
    if (baseScore <= 0) continue;
    for (const n of doc.lines) {
      const lineTokens = new Set(lineTokensOf(sliceLines(index.source, index.lineStarts, n, n)));
      let matched = 0;
      for (const t of termSet) if (lineTokens.has(t)) matched++;
      if (matched === 0) continue;
      const score = rank === "structure" ? baseScore + structureBonus(index, n) : baseScore;
      hits.push({ line: n, docId: doc.id, score, method: hitMethod(layer, matched, termSet.size) });
    }
  }
  return hits.sort(byScoreThenLine);
}

/**
 * 普通词搜索（无语法符号）：BM25 层有命中即返回，全文档零命中时才走 fuzzy 兜底（两层不混合）。
 * `caseSensitive` 为 true 时要求精确大小写并关闭 fuzzy 兜底层。
 * 返回的 `terms` 为小写聚焦词集（主层切词或兜底层扩展词），供 hitFormat 行内定位使用。
 */
function runPlainSearch(
  index: SearchIndex,
  query: string,
  caseSensitive = false,
  rank: SearchRank = "bm25",
): { hits: SearchHit[]; terms: string[] } {
  const queryTerms = [...new Set(caseSensitive ? tokenizePreservingCase(query) : tokenize(query))];
  if (queryTerms.length === 0) return { hits: [], terms: [] };
  const hits = collectHits(index, { terms: queryTerms, layer: "bm25", caseSensitive, rank });
  if (hits.length > 0) {
    // 命中行聚焦在行的小写形上定位，terms 折叠成小写以对齐索引下标
    return { hits, terms: caseSensitive ? queryTerms.map((t) => t.toLowerCase()) : queryTerms };
  }
  // case_sensitive 关闭英文拼写容错兜底层：零命中即返回空
  if (caseSensitive) return { hits: [], terms: [] };
  const expanded = [...new Set(queryTerms.flatMap((t) => fuzzyExpand(t, index.vocab)))];
  if (expanded.length === 0) return { hits: [], terms: [] };
  return { hits: collectHits(index, { terms: expanded, layer: "fuzzy", caseSensitive, rank }), terms: expanded };
}

/** 一条已编译的查询词（语法模式下，字段限定参与行级匹配） */
interface CompiledTerm {
  text: string;
  field?: QueryField;
}

interface CompiledClauses {
  positives: CompiledTerm[];
  required: CompiledTerm[];
  excluded: CompiledTerm[];
  scoreTerms: string[];
}

interface ClauseAccumulator {
  positives: CompiledTerm[];
  required: CompiledTerm[];
  excluded: CompiledTerm[];
  seenPos: Set<string>;
  seenReq: Set<string>;
  seenExc: Set<string>;
}

/** 把一个基础词按其子句的 required/excluded/field 归入累加器（去重键 = 字段 + 文本） */
function addCompiledTerm(clause: TermClause, term: string, acc: ClauseAccumulator): void {
  const key = `${clause.field ?? ""}\u0000${term}`;
  const entry: CompiledTerm = clause.field === undefined ? { text: term } : { text: term, field: clause.field };
  if (clause.excluded) {
    if (!acc.seenExc.has(key)) {
      acc.seenExc.add(key);
      acc.excluded.push(entry);
    }
    return;
  }
  if (!acc.seenPos.has(key)) {
    acc.seenPos.add(key);
    acc.positives.push(entry);
  }
  if (clause.required && !acc.seenReq.has(key)) {
    acc.seenReq.add(key);
    acc.required.push(entry);
  }
}

/**
 * 将语法子句按大小写敏感度切分为基础词列表（去重键含字段，required 词同时进入 positives）。
 */
function compileClauses(clauses: readonly TermClause[], caseSensitive: boolean): CompiledClauses {
  const queryTokens = caseSensitive ? (t: string) => tokenizePreservingCase(t) : tokenize;
  const acc: ClauseAccumulator = {
    positives: [],
    required: [],
    excluded: [],
    seenPos: new Set(),
    seenReq: new Set(),
    seenExc: new Set(),
  };
  for (const clause of clauses) {
    for (const term of queryTokens(clause.raw)) addCompiledTerm(clause, term, acc);
  }
  const uniqueTexts = [...new Set(acc.positives.map((p) => p.text))];
  const scoreTerms = caseSensitive ? uniqueTexts.map((t) => t.toLowerCase()) : uniqueTexts;
  return { positives: acc.positives, required: acc.required, excluded: acc.excluded, scoreTerms };
}

/** 词在当前行是否出现，带字段限定时要求行归属类别匹配 */
function termPresent(term: CompiledTerm, field: QueryField, tokens: ReadonlySet<string>): boolean {
  if (term.field !== undefined && term.field !== field) return false;
  return tokens.has(term.text);
}

/** 单行是否满足语法过滤并返回正词命中数：不合格 → -1；合格 → matched（≥1） */
function matchLineTerms(compiled: CompiledClauses, field: QueryField, tokens: ReadonlySet<string>): number {
  let matched = 0;
  for (const term of compiled.positives) if (termPresent(term, field, tokens)) matched++;
  if (matched === 0) return -1;
  if (!compiled.required.every((term) => termPresent(term, field, tokens))) return -1;
  if (compiled.excluded.some((term) => termPresent(term, field, tokens))) return -1;
  return matched;
}

/**
 * 语法 term 模式的行级命中：沿用节级 BM25 打分，在候选行上追加 required/excluded/field 过滤。
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- 与既有的 collectHits 同构（双层扫描 + 早退），复杂度来自必要的逐行过滤
function collectHitsTerm(
  index: SearchIndex,
  compiled: CompiledClauses,
  caseSensitive: boolean,
  rank: SearchRank,
): SearchHit[] {
  const lineTokensOf = caseSensitive ? (text: string) => tokenizePreservingCase(text, true) : indexTokens;
  const corpus = { docFreq: index.docFreq, docCount: index.docs.length };
  const total = compiled.positives.length;
  const hits: SearchHit[] = [];
  for (const doc of index.docs) {
    const baseScore = bm25Score(compiled.scoreTerms, doc.tf, corpus);
    if (baseScore <= 0) continue;
    for (const n of doc.lines) {
      const tokens = new Set(lineTokensOf(sliceLines(index.source, index.lineStarts, n, n)));
      const matched = matchLineTerms(compiled, lineFieldOf(index, n), tokens);
      if (matched < 0) continue;
      const score = rank === "structure" ? baseScore + structureBonus(index, n) : baseScore;
      hits.push({ line: n, docId: doc.id, score, method: matched === total ? "exact" : "partial" });
    }
  }
  return hits.sort(byScoreThenLine);
}

/** 语法 term 模式入口：编译子句后交 collectHitsTerm 扫描 */
function runTermSearch(
  index: SearchIndex,
  spec: TermQuerySpec,
  caseSensitive: boolean,
  rank: SearchRank,
): { hits: SearchHit[]; terms: string[] } {
  const compiled = compileClauses(spec.clauses, caseSensitive);
  if (compiled.positives.length === 0) return { hits: [], terms: [] };
  const hits = collectHitsTerm(index, compiled, caseSensitive, rank);
  const terms = [...new Set(compiled.positives.map((p) => p.text.toLowerCase()))];
  return { hits, terms };
}

/**
 * 正则模式：逐行 test，不跨行。默认按行号升序，`rank="structure"` 时按节深度浅→深再行号。
 * g/y 已在解析期忽略，regex 恒非全局，逐行 test 无 lastIndex 残留。
 */
function runRegexSearch(index: SearchIndex, regex: RegExp, rank: SearchRank): SearchHit[] {
  const hits: SearchHit[] = [];
  const lastLine = index.lineStarts.length;
  for (let n = 1; n <= lastLine; n++) {
    const text = sliceLines(index.source, index.lineStarts, n, n);
    if (!regex.test(text)) continue;
    hits.push({ line: n, docId: index.lineOwner.get(n) ?? PREAMBLE_DOC_ID, score: 0, method: "regex" });
  }
  if (rank === "structure") {
    hits.sort(
      (a, b) => (index.depthByDocId.get(a.docId) ?? 0) - (index.depthByDocId.get(b.docId) ?? 0) || a.line - b.line,
    );
  }
  return hits;
}

/**
 * 统一搜索入口：解析 query 后分派到正则 / 普通词 / 语法词路径。
 * 语法错误时兜底返回空命中（上游 router 已先校验并转 -32602）。
 */
export function runSearch(
  index: SearchIndex,
  query: string,
  caseSensitive = false,
  rank: SearchRank = "bm25",
): { hits: SearchHit[]; terms: string[] } {
  const parsed = parseQuerySyntax(query);
  if (!parsed.ok) return { hits: [], terms: [] };
  const spec = parsed.spec;
  if (spec.mode === "regex") return { hits: runRegexSearch(index, spec.regex, rank), terms: [] };
  ensureSearchTerms(index);
  if (!spec.usedSyntax) return runPlainSearch(index, query, caseSensitive, rank);
  return runTermSearch(index, spec, caseSensitive, rank);
}
