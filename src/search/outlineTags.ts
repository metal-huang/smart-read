/**
 * 大纲条目高频词 tags（DESIGN M4 search §6，裁定 4）：每节 top 5 高频词，
 * 每个最长 20 码位、按词频降序，渲染在大纲行尾注后（`[npm, install, 配置]`）。
 * 与 search 共用同一份索引统计（df 来自 SearchIndex.docFreq，一次建好两边用）。
 *
 * 候选词五道过滤（校准取值依据见 IMPL）：
 * ①内置英文功能词小表——不过滤的话英文文档的 tags 恒为 the/and/of，毫无信息量；
 * ②df 比率 > 0.5 的词（遍布各节的词没有区分度，与结构评分器 STOPWORD_DF_RATIO 同一思路，
 *   CJK 的"的/是"靠这道兜住）；桶太少（<4）时比率失真，这道停用；
 * ③码位长度 < 2 的词——索引里的 CJK unigram 是为单字查询打分准备的，
 *   单字当标签信息量不足（词才是语义单元）；
 * ④纯数字串——"10"/"11"这类编号词对小节没有表意能力；
 * ⑤含 CJK 功能字的 bigram——bigram 滑窗不辨词边界，功能字参与的切分（"与整"/"为镜"）
 *   多半不是词；真词边界要分词器才能判（仓禁重型 NLP 依赖），两个内容字组成的跨界噪声
 *   （"台总"类）是已知上限，IMPL 记档。
 * 同频决胜：先按 df 降序（在全文档更多节出现的词更有代表性），再按码元字典序（确定性）。
 */
import type { SearchIndex, SearchSectionDoc } from "./searchIndex.js";
import { takeChars } from "./text.js";

export interface TagOptions {
  /** 每节最多几个 tag（裁定 4：5） */
  maxTags: number;
  /** 单个 tag 的码位上限（裁定 4：20），超出直接截断 */
  maxChars: number;
}

/** 英文功能词小表：只收"当 tag 一定没有信息量"的闭类词，不收可争议的内容词 */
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

/** df 比率功能词阈值（与结构评分器 STOPWORD_DF_RATIO 同值同思路） */
const STOP_DF_RATIO = 0.5;

/**
 * CJK 功能字：bigram 含其一即不当 tag。只收虚字/代词/助词这类"参与组成的 bigram 多半不是词"的字；
 * 能愿类（会/可/要）与数词（二/三）不收——"会议"/"可见"/"三层"是正当标签。
 */
const CJK_FUNCTION_CHARS = new Set(
  Array.from(
    "的了是在和与及或并等为被把让向从就都也不一个这那它们我你他她着过呢吗吧啊呀嘛之其于以所而且若但因却再又还只才刚已曾将很太最更",
  ),
);

export function sectionTags(
  doc: SearchSectionDoc,
  docFreq: ReadonlyMap<string, number>,
  docCount: number,
  opts: TagOptions,
): string[] {
  const candidates = [...doc.tf.entries()].filter(([term]) => {
    const chars = Array.from(term);
    if (chars.length < 2) return false;
    if (STOPWORDS.has(term)) return false;
    if (/^\d+$/.test(term)) return false;
    if (chars.some((c) => CJK_FUNCTION_CHARS.has(c))) return false;
    if (docCount >= 4 && (docFreq.get(term) ?? 0) / docCount > STOP_DF_RATIO) return false;
    return true;
  });
  // 词频降序 → 同频按 df 降序（更有全文档代表性的靠前）→ 码元字典序（跨环境确定性，不用 localeCompare）
  candidates.sort(
    (a, b) =>
      b[1] - a[1] || (docFreq.get(b[0]) ?? 0) - (docFreq.get(a[0]) ?? 0) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  return candidates.slice(0, opts.maxTags).map(([term]) => takeChars(term, opts.maxChars));
}

/** 全文各节的 tags（键 = section_id 或 PREAMBLE_DOC_ID；空候选给空数组，调用方渲染时不印） */
export function buildAllTags(index: SearchIndex, opts: TagOptions): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const doc of index.docs) out.set(doc.id, sectionTags(doc, index.docFreq, index.docs.length, opts));
  return out;
}
