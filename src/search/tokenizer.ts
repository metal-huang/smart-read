/**
 * 词法切分：英文按词边界，CJK（Han/Hiragana/Katakana/Hangul）按双字滑窗 bigram
 * （设计 §2.1 裁定，禁止重型 NLP 分词依赖）。
 * M2 供结构评分器使用；M4 供 BM25/语义混合检索使用。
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

/** 集合 Jaccard 相似度（空集对空集记 0，避免「无词=完全相似」的虚高） */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
