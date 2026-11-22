/**
 * 搜索索引与查询管线（DESIGN M4 search §5，裁定 2/3；2026-11-18 检索增强 §二-§四）。
 *
 * 建档单元是**节**：每节拥有的源文件行 = 自己的行区间减去各子节区间
 * （一行的属主是包含它的最深的节——与裁定 20/24"行号落区间取最深一节"同一语义，
 * 父节末尾、子节之间的 trailing 行因此归父节）。首个根标题之前的散行（frontmatter、
 * 导语）没有属主，归入 PREAMBLE 桶：能被搜到，格式化时没有锚点可印。
 *
 * 查询管线（裁定 3 的三层策略）：BM25 打分取正分节、节内找命中行 →
 * 全文档零命中时 fuzzy 兜底（编辑距离扩展词项，整层标 `fuzzy`，不混合打分；
 * 2026-09-27 裁定②起仅 ASCII 词参与扩展，CJK 查询零命中即空）。
 *
 * 2026-11-18 检索增强在不改默认行为的前提下加了两条支路：
 * - **查询语法（term 模式）**：不带语法符号的 query（usedSyntax=false）走 `runPlainSearch`，
 *   代码路径与今天逐字节一致；带 `-`/`+`/`field:`/转义/引号的 query 走 `runTermSearch`——
 *   节级 BM25 打分不变，只在候选行上按 required/excluded/field 过滤。
 * - **正则模式**：`/pattern/flags` 逐行 test，不走词集、不走 fuzzy。
 *
 * `rank="structure"` 为 opt-in：term 模式在 BM25 上加结构奖励（见 structureBonus），
 * 正则模式按节深度浅→深再行号。默认 `rank="bm25"` 不改任何排序。
 */
import { CONFIG } from "../config.js";
import { tokenize, tokenizeForIndex, tokenizePreservingCase } from "./tokenizer.js";
import { bm25Score, fuzzyExpand } from "./bm25.js";
import { sliceLines } from "../pipeline/sectionIndexer.js";
import type { CodeSpan } from "../pipeline/structureParser.js";
import { createIcuTokenizer, type WordTokenizer } from "./wordTokenizer.js";
import { parseQuerySyntax, type QueryField, type TermClause, type TermQuerySpec } from "./querySyntax.js";
import type { IndexedNode, SearchRank } from "../types.js";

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
  /**
   * 行号 → 该行作为真标题行（可锚定节点 lineRange[0]）时的节嵌套深度（根=1）。
   * 只收真标题行；body 行与 tag 行不在表内。结构奖励与字段判定（title 行）都读它。
   */
  titleLineDepth: Map<number, number>;
  /** 节 id → 嵌套深度（根节=1；PREAMBLE=0；chunk 桶=1）。正则 rank=structure 排序用 */
  depthByDocId: Map<string, number>;
  /**
   * frontmatter 块行区间（1-based 含围栏）：判定 tag 行用。由 buildParsedDoc 建索引后回填
   * （ParsedDoc.frontmatterRange 透传），无 frontmatter 时为 undefined。
   */
  frontmatterRange?: { startLine: number; endLine: number };
  /** 原文与行偏移表（ParsedDoc 那份的引用，随文档版本共生死；命中行取词与渲染取原文都靠它） */
  source: string;
  lineStarts: number[];
  /**
   * 全文代码区间（UTF-16 码元偏移，左闭右开；来自 ParsedDoc.codeSpans，2026-11-22 DESIGN §四）。
   * 大纲 tags 的「代码块词」判据用它算每个候选词落在代码里的占比；搜索打分不读它。
   */
  codeSpans: CodeSpan[];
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

export interface SearchIndexOptions {
  /** 词级切词策略（大纲 tags 用，裁定 T2）。缺省 = 内置 ICU；入口按配置解析后传实例 */
  tokenizer?: WordTokenizer;
  /** 全文代码区间（tags 的代码块词判据，2026-11-22 DESIGN §四）；缺省 = 无代码区间 */
  codeSpans?: readonly CodeSpan[];
}

export function buildSearchIndex(
  roots: IndexedNode[],
  source: string,
  lineStarts: number[],
  opts: SearchIndexOptions = {},
): SearchIndex {
  const tokenizer = opts.tokenizer ?? createIcuTokenizer();
  const docs: SearchSectionDoc[] = [];
  const lineOwner = new Map<number, string>();
  const anchorable = new Map<string, IndexedNode>();
  const titleLineDepth = new Map<number, number>();
  const depthByDocId = new Map<string, number>();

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
  return {
    docs,
    lineOwner,
    docFreq,
    wordDocFreq,
    vocab,
    anchorable,
    titleLineDepth,
    depthByDocId,
    source,
    lineStarts,
    codeSpans: [...(opts.codeSpans ?? [])],
  };
}

export interface SearchHit {
  line: number;
  docId: string;
  /** 属主节的排序分（同节命中同分——结构模式下逐行加不同奖励；不进呈现） */
  score: number;
  /**
   * 命中档位（DESIGN search命中标注分层，裁定 S1/S2）：exact=该行含**全部**查询词；
   * partial=该行只含部分查询词（多词查询才有）；fuzzy=拼写容错兜底层（整层恒标，裁定 3）；
   * regex=正则模式下该行匹配 pattern（DESIGN 20261118 §三，不做词集分层）。
   * 主层每条命中都要求该行切词后确含查询词之一——exact/partial 只表达"命中词齐不齐"，
   * 单词查询的主层命中恒为 exact，即确定性存在性核对的依据。
   */
  method: "exact" | "partial" | "fuzzy" | "regex";
}

/** 命中档位：兜底层整层恒标 fuzzy；主层按行级命中词数分 exact/partial（抽成函数压 collectHits 复杂度） */
function hitMethod(layer: "bm25" | "fuzzy", matched: number, total: number): SearchHit["method"] {
  if (layer === "fuzzy") return "fuzzy";
  return matched === total ? "exact" : "partial";
}

/** 命中排序：分降序，同分按行号升序 */
const byScoreThenLine = (a: SearchHit, b: SearchHit): number => b.score - a.score || a.line - b.line;

/**
 * 结构奖励（DESIGN 20261118 §四）：title 行命中加 `titleBonus/节深度`（越浅越高），
 * tag（frontmatter）行加 `tagBonus`，body 行不加。仅 `rank="structure"` 调用。
 */
function structureBonus(index: SearchIndex, line: number): number {
  const depth = index.titleLineDepth.get(line);
  if (depth !== undefined) return CONFIG.searchRankTitleBonus / depth;
  const fm = index.frontmatterRange;
  if (fm !== undefined && line >= fm.startLine && line <= fm.endLine) return CONFIG.searchRankTagBonus;
  return 0;
}

/** 一行按位置归属于哪一类：frontmatter 块内=tag，真标题行=title，其余=body（DESIGN §二-2） */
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

/** 用打分词集扫正分节的属主行，产出行级命中；按（分降序, 行号升序）排序。
 *  layer 只区分主层/兜底：兜底整层恒标 fuzzy（裁定 3 不混合）；主层按行级命中词数分 exact/partial。
 *  caseSensitive（2026-11-16）：为 true 时行级判定改用保留大小写的切词与词集，要求大小写完全一致。
 *  rank（2026-11-18）：structure 时逐行加结构奖励，bm25 时 score 恒为节级 BM25（行为不变）。 */
function collectHits(index: SearchIndex, opts: CollectOpts): SearchHit[] {
  const { terms, layer, caseSensitive, rank } = opts;
  const termSet = new Set(terms);
  // 候选打分恒走小写 tf（DESIGN 20261115 §2：小写是大写的超集，不会漏候选）。case_sensitive
  // 时 terms 是原样大小写，打分前折叠成小写才对得上索引词表；行级判定则用原样 terms 与原样行词表比。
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
 * 对一份已解析文档跑一次搜索（**默认/无语法路径**，与 2026-11-18 之前逐字节一致）。
 * BM25 层有命中即返回；全文档零命中才走 fuzzy 兜底——两层绝不混合（裁定 3），`method` 让 Agent
 * 自己判断信不信。query 切不出任何词（纯标点/空白）或 fuzzy 也扩展不出词时返回空数组，由调用方
 * 走"空命中 + 建议"路径。回带 `terms` = 本层实际使用的词集（主层=切词去重，兜底层=扩展后词表）：
 * 命中行聚焦取窗的定位词源（2026-10-10）——兜底层命中的行含的是扩展词而非原始查询词，
 * 聚焦必须拿扩展词去行内 indexOf 才找得到命中点。
 *
 * `caseSensitive`（2026-11-16，可选，默认 false）：为 true 时查询词按原样大小写切词，
 * 行级命中要求大小写完全一致；且**关闭 fuzzy 兜底层**（零命中即空 + 建议）。缺省 false 时
 * 代码路径与今天逐字节一致。CJK 无大小写，两种模式结果应一致。
 * `rank`（2026-11-18，可选，默认 "bm25"）：structure 时在 BM25 上加结构奖励；bm25 时行为不变。
 */
function runPlainSearch(
  index: SearchIndex,
  query: string,
  caseSensitive = false,
  rank: SearchRank = "bm25",
): { hits: SearchHit[]; terms: string[] } {
  // 缺省（caseSensitive=false）走 tokenize，逐字节保留原有「一律不分大小写」行为。
  const queryTerms = [...new Set(caseSensitive ? tokenizePreservingCase(query) : tokenize(query))];
  if (queryTerms.length === 0) return { hits: [], terms: [] };
  const hits = collectHits(index, { terms: queryTerms, layer: "bm25", caseSensitive, rank });
  if (hits.length > 0) {
    // 命中行聚焦在行的小写形上定位（hitFormat），terms 需折叠成小写才找得到出现位置；
    // case_sensitive 命中已保证精确大小写存在，折叠只改字符不改下标，聚焦结果不变。
    return { hits, terms: caseSensitive ? queryTerms.map((t) => t.toLowerCase()) : queryTerms };
  }
  // case_sensitive 关闭英文拼写容错兜底层（DESIGN 20261115 §3.2）：零命中即返回空，
  // 不返回大小写折叠词表上的拼写变体（那与「必须同大小写」自相矛盾）。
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
 * 把语法子句按 case 敏感度切成一串基础词（一个 raw 子句可能切出多个词，如引号内的 `"a b"`）。
 * 查询侧用 `tokenize`（不补 CJK 单字，与 runPlainSearch 的查询侧同口径）；去重键含字段，
 * 同一文本在不同字段下视为不同约束。required 词同时进 positives（参与 matched/total）。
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

/** 词在当前行（已按大小写敏感度切词）是否出现，字段限定要求行的归属类别匹配 */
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
 * 语法 term 模式的行级命中（DESIGN §二）：节级 BM25 打分与 runPlainSearch 同口径，只在候选行上
 * 追加 required/excluded/field 过滤。命中要求：含 ≥1 个正词、含全部必需词、不含任何排除词。
 * matched 计正词命中数，方法仍按 matched/total 分 exact/partial（`+` 只让行必须含该词，档位定义不变）。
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

/** 语法 term 模式入口：先编译子句，无正词即空（纯标点/空白），再交给 collectHitsTerm */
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
 * 正则模式（DESIGN §三）：对每行原文单独 test，不拼全文、不跨行。
 * 默认按行号升序（文档序）；`rank="structure"` 时按节深度浅→深、再行号。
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
 * 统一入口：解析 query 后按模式分派。
 * - 正则模式 → runRegexSearch；
 * - term 模式且不含语法符号（usedSyntax=false）→ runPlainSearch（逐字节等同现状）；
 * - term 模式含语法 → runTermSearch（required/excluded/field 过滤，不走 fuzzy）。
 * 语法错误时返回空命中（router 会先用 parseQuerySyntax 校验并转 -32602；此处只做兜底不抛异常）。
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
  if (!spec.usedSyntax) return runPlainSearch(index, query, caseSensitive, rank);
  return runTermSearch(index, spec, caseSensitive, rank);
}
