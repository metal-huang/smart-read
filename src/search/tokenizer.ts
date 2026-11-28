/**
 * 词法切分（bigram）：英文按词边界，CJK（Han/Hiragana/Katakana/Hangul）按双字滑窗 bigram
 * （设计 §2.1 裁定，禁止重型 NLP 分词依赖）。
 * M2 供结构评分器使用；M4 供 BM25/语义混合检索使用。
 *
 * 正则底座 `CJK_RUN` / `TOKEN_RE` 已下沉到 util/text/tokenizer（跨层共享纯常量），此处直接引用。
 */
import { CJK_RUN, TOKEN_RE } from "../util/text/tokenizer.js";

/**
 * 一个 CJK run 的 token 流：双字滑窗 bigram；`withUnigrams` 时再按**字位**补单字
 * （每字恰好一次——经 bigram 中转拆字会让 run 内部字被计两次、边界字一次，tf 系统性失真，
 * 2026-09-26 五路对抗审查发现）。滑窗必须按码位（`Array.from`）：非 BMP 的 Han 扩展区字
 * 是 surrogate 对，按 UTF-16 码元 `slice(i, i+2)` 会切成孤儿 surrogate 垃圾 token。
 */
function cjkTokens(run: string, withUnigrams: boolean): string[] {
  const chars = Array.from(run);
  if (chars.length === 1) return [run];
  const tokens: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) {
    tokens.push(chars[i] + chars[i + 1]); // CJK bigram 双字滑窗
  }
  if (withUnigrams) tokens.push(...chars);
  return tokens;
}

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    tokens.push(...(CJK_RUN.test(run) ? cjkTokens(run, false) : [run]));
  }
  return tokens;
}

/**
 * 索引侧分词（批 B）：bigram 之外按字位补 CJK 单字。单字查询（"装"）由此有真实 tf/df；
 * 单字几乎遍布各节 ⇒ df 高 ⇒ idf 低 ⇒ 天然降权，不用人为调权。
 */
export function tokenizeForIndex(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    tokens.push(...(CJK_RUN.test(run) ? cjkTokens(run, true) : [run]));
  }
  return tokens;
}

/**
 * 保留大小写的切词（2026-11-16 case_sensitive 开关，DESIGN 20261115 §4.1）。
 * 与 `tokenize` / `tokenizeForIndex` 等价，唯一区别是**不做 `toLowerCase`**：查询词与命中行
 * 都按原样大小写切词，`Install` 与 `install` 是两个不同词元。复用同一 `TOKEN_RE`，不另立正则。
 * `withUnigrams=true` 时行为对齐 `tokenizeForIndex`（CJK run 补单字），供行级判定使用，
 * 从而让 CJK 单字查询在两种模式下命中行一致（CJK 无大小写，两模式结果应逐行相同）。
 */
export function tokenizePreservingCase(text: string, withUnigrams = false): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const run = match[0];
    tokens.push(...(CJK_RUN.test(run) ? cjkTokens(run, withUnigrams) : [run]));
  }
  return tokens;
}
