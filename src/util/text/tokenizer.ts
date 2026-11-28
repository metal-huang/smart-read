/**
 * 词法切分的正则底座（纯常量）：CJK run 与全量 token 正则。
 *
 * 由 search 的 bigram 切分（search/tokenizer.ts）、词级切词策略（wordTokenizer）、
 * BM25 与大纲 tags 共同依赖，故下沉到无业务语义的 util/text 地基层。
 */

/** CJK 单字符（ surrogate 对按整字处理：正则带 u 标志匹配码位，切片按 `Array.from` 码位循环） */
export const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
/**
 * 全量 token 正则：英文/数字/下划线连串 + CJK 连串。wordTokenizer（大纲 tags 的词级切分）
 * 复用它保证英文词元行为与 tokenize 逐字一致——两边只允许 CJK run 的处理方式不同。
 *
 * 字符类含大写 A-Z（2026-11-16 case_sensitive 落地）：保留大小写的切词必须能识别大写字母，
 * 否则 `Install` 只会切出 `nstall`。既有调用方（tokenize / tokenizeForIndex / wordTokenizer /
 * wordStarts）一律先 `toLowerCase()` 再匹配，折叠后不再有大写字母，故加入 A-Z 对它们逐字节无影响。
 */
export const TOKEN_RE = /[a-zA-Z0-9_]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
