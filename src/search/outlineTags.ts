/**
 * 大纲条目 tags（DESIGN 20261009 tags切词策略可插拔，裁定 T1/T5/T6）：每节 top 5 个词，
 * 每个最长 20 码位、按词频降序，渲染在大纲行尾注后（`[npm, install, 配置]`）。
 * 数据源是按词切的 wordTf（裁定 T1）——tags 以词形展示给读者，碎片与假词直接误导，
 * bigram 滑窗不辨词边界（「层解」「么睡」「走神」皆病例），search 的 bigram 检索不受影响。
 *
 * 候选先扣后滤（裁定 T6 次序：先扣标题回声，后跑过滤）：
 * ⓪本节标题词全额扣除（tags 只含正文里超出标题的信息；PREAMBLE/chunk 桶无标题跳过）；
 * ①英文停用词小表——不过滤的话英文文档的 tags 恒为 the/and/of，毫无信息量；
 * ②df 比率 > 0.5 的词（遍布各节的词没有区分度；读 wordTf 词表自己的 wordDocFreq），
 *   桶太少（<4）时比率失真，这道停用；
 * ③码位长度 < 2 的词——ICU 对词典未收录词拆出的单字（「铁律」→铁/律）信息量不足；
 * ④纯数字串——"10"/"11"这类编号词对小节没有表意能力；
 * ⑤CJK 双字虚词黑名单（整词级，裁定 T5）——词典整词含功能字是正当词（「会议」「可见」），
 *   不做按字过滤；只拦「为什么」「这些」这类整词即虚词的词。取值依据记 IMPL。
 * 同频决胜：先按 df 降序（在全文档更多节出现的词更有代表性），再按码元字典序（确定性）。
 */
import type { SearchIndex, SearchSectionDoc } from "./searchIndex.js";
import { createIcuTokenizer, type WordTokenizer } from "./wordTokenizer.js";
import { takeChars } from "./text.js";

export interface TagOptions {
  /** 每节最多几个 tag（裁定 4：5） */
  maxTags: number;
  /** 单个 tag 的码位上限（裁定 4：20），超出直接截断 */
  maxChars: number;
}

/** 英文停用词小表：只收"当 tag 一定没有信息量"的闭类词，不收可争议的内容词 */
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "not",
  "no",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "may",
  "might",
  "if",
  "when",
  "where",
  "which",
  "who",
  "what",
  "how",
  "than",
  "then",
  "so",
  "we",
  "you",
  "he",
  "she",
  "they",
  "them",
  "his",
  "her",
  "their",
  "our",
  "your",
  "my",
  "me",
  "him",
  "us",
]);

/** df 比率停用词阈值（与结构评分器 STOPWORD_DF_RATIO 同值同思路） */
const STOP_DF_RATIO = 0.5;

/**
 * CJK 双字虚词黑名单（裁定 T5，整词级）：词级切分后 bigram 功能字问题消失，
 * 换拦「整词本身就是虚词」的词——代词/助词/连接词/疑问词。不收数词与能愿类
 * （「三层」「可见」是正当标签）。取值依据见 IMPL。
 */
const CJK_FUNCTION_WORDS = new Set([
  "为什么",
  "什么",
  "怎么",
  "这样",
  "那样",
  "这么",
  "那么",
  "这些",
  "那些",
  "这个",
  "那个",
  "如果",
  "但是",
  "可是",
  "不过",
  "然后",
  "还是",
  "因为",
  "所以",
  "我们",
  "你们",
  "他们",
  "她们",
  "它们",
  "自己",
  "大家",
  "可以",
  "应该",
  "没有",
  "不是",
  "就是",
  "也是",
  "都是",
  "还有",
  "以及",
  "或者",
  "并且",
  "而且",
  "的话",
  "有些",
  "一些",
  "一样",
  "一直",
  "一点",
]);

/** 词级候选过滤上下文（df 比率过滤 ② 需要；缺省 = 不做 df 过滤，供单段落本地词频复用） */
export interface WordFilterContext {
  /** 词 → 出现在几个桶（SearchIndex.wordDocFreq）；缺省 = 不跑 df 比率过滤 */
  wordDocFreq?: ReadonlyMap<string, number>;
  /** 桶总数（SearchIndex.docs.length）；与 wordDocFreq 同时给才跑 df 比率过滤 */
  docCount?: number;
}

/** 形态类过滤：码位长度 <2 与纯数字串（对 tag/clue 均无表意能力） */
function failsShapeFilter(term: string): boolean {
  if (Array.from(term).length < 2) return true;
  return /^\d+$/.test(term);
}

/** 词汇类过滤：英文停用词小表与 CJK 整词虚词黑名单 */
function failsLexicalFilter(term: string): boolean {
  return STOPWORDS.has(term) || CJK_FUNCTION_WORDS.has(term);
}

/** df 比率过滤：遍布各节的词没有区分度；桶太少（<4）时比率失真，这道停用（缺 df 材料时跳过） */
function failsDfFilter(term: string, ctx: WordFilterContext): boolean {
  const { wordDocFreq, docCount } = ctx;
  return (
    wordDocFreq !== undefined &&
    docCount !== undefined &&
    docCount >= 4 &&
    (wordDocFreq.get(term) ?? 0) / docCount > STOP_DF_RATIO
  );
}

/**
 * 词级候选五道过滤链（裁定 T5/T6，title echo 扣除 ⓪ 由调用方先做）：
 * ①英文停用词 ②df 比率 >0.5（桶太少 <4 时失真，跳过）③码位长度 <2 ④纯数字串 ⑤CJK 整词虚词黑名单。
 * 抽成单一来源：大纲 tags 与 paragraph_map 的「词频 top 词」线索共用同一套口径，不各写一份。
 */
export function isWordCandidate(term: string, ctx: WordFilterContext = {}): boolean {
  return !failsShapeFilter(term) && !failsLexicalFilter(term) && !failsDfFilter(term, ctx);
}

export function sectionTags(
  doc: SearchSectionDoc,
  wordDocFreq: ReadonlyMap<string, number>,
  docCount: number,
  opts: TagOptions,
  /** 标题回声扣除（裁定 T6）：本节标题词元集合；缺省 = 不扣（PREAMBLE/chunk 桶） */
  exclude?: ReadonlySet<string>,
): string[] {
  const candidates: Array<[string, number]> = [];
  const ctx: WordFilterContext = { wordDocFreq, docCount };
  for (const [term, count] of doc.wordTf) {
    if (exclude?.has(term)) continue; // ⓪ 先扣后滤
    if (!isWordCandidate(term, ctx)) continue;
    candidates.push([term, count]);
  }
  // 词频降序 → 同频按 df 降序（更有全文档代表性的靠前）→ 码元字典序（跨环境确定性，不用 localeCompare）
  candidates.sort(
    (a, b) =>
      b[1] - a[1] ||
      (wordDocFreq.get(b[0]) ?? 0) - (wordDocFreq.get(a[0]) ?? 0) ||
      (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  return candidates.slice(0, opts.maxTags).map(([term]) => takeChars(term, opts.maxChars));
}

/**
 * 全文各节的 tags（键 = section_id 或 PREAMBLE_DOC_ID；空候选给空数组，调用方渲染时不印）。
 * 标题回声扣除只对可锚定节（真标题节）生效——anchorable 不含 PREAMBLE 与 chunk 桶，天然跳过。
 * 标题经与正文同一策略切词（裁定 T6），井号等非词字符不产出词元。
 */
export function buildAllTags(
  index: SearchIndex,
  opts: TagOptions,
  tokenizer: WordTokenizer = createIcuTokenizer(),
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const doc of index.docs) {
    const node = index.anchorable.get(doc.id);
    const exclude = node ? new Set(tokenizer.words(node.title)) : undefined;
    out.set(doc.id, sectionTags(doc, index.wordDocFreq, index.docs.length, opts, exclude));
  }
  return out;
}
