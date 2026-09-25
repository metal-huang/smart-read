/**
 * 词法切分：英文按词边界，CJK（Han/Hiragana/Katakana/Hangul）按双字滑窗 bigram
 * （设计 §2.1 裁定，禁止重型 NLP 分词依赖）。
 * M2 供结构评分器使用；M4 供 BM25/语义混合检索使用。
 */

/** CJK 单字符（不含扩展区， surrogate 对按整字处理见正则 u 标志） */
export const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
const TOKEN_RE = /[a-z0-9_]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    if (CJK_RUN.test(run)) {
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.push(run.slice(i, i + 2)); // CJK bigram 双字滑窗
        }
      }
    } else {
      tokens.push(run);
    }
  }
  return tokens;
}

/** 相邻词集合（bigram 词表），供 Jaccard 衔接度计算 */
export function bigramSet(text: string): Set<string> {
  return new Set(tokenize(text));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
