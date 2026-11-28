/**
 * 词级候选过滤链（DESIGN 20261009 tags切词策略可插拔，裁定 T5/T6）：英文停用词、df 比率、
 * 形态（码位长度 / 纯数字串）与 CJK 整词虚词黑名单。
 *
 * 这是「什么词够格当 tag / 线索词」的纯判定，无业务语义（不认任何具体业务词表之外的东西，
 * 也不 import 业务层），被 search（大纲 tags）与 pipeline（段落词频线索）两层共用，
 * 故下沉到 util/text。标题回声扣除（⓪）由调用方先做，不在本链内。
 */

/**
 * 词级候选过滤上下文（df 比率过滤 ② 需要；缺省 = 不做 df 过滤，供单段落本地词频复用）
 */
export interface WordFilterContext {
  /** 词 → 出现在几个桶（SearchIndex.wordDocFreq）；缺省 = 不跑 df 比率过滤 */
  wordDocFreq?: ReadonlyMap<string, number>;
  /** 桶总数（SearchIndex.docs.length）；与 wordDocFreq 同时给才跑 df 比率过滤 */
  docCount?: number;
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
