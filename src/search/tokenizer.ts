/**
 * 词法切分（bigram）：英文按词边界，CJK（Han/Hiragana/Katakana/Hangul）按双字滑窗 bigram。
 * 供检索索引与查询分词使用；正则常量 `CJK_RUN` / `TOKEN_RE` 来自 util/text/tokenizer。
 */
import { CJK_RUN, TOKEN_RE } from "../util/text/tokenizer.js";

/**
 * 一个 CJK run 的 token 流：双字滑窗 bigram；`withUnigrams` 时按码位补每个单字一次。
 * 按码位（`Array.from`）滑窗，避免把非 BMP 字符切为孤立代理项。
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

/** 索引侧分词：除 bigram 外按字位补 CJK 单字，使单字查询具备真实 tf/df 并借高 df 自然降权 */
export function tokenizeForIndex(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    tokens.push(...(CJK_RUN.test(run) ? cjkTokens(run, true) : [run]));
  }
  return tokens;
}

/**
 * 保留大小写的切词：与 `tokenize` / `tokenizeForIndex` 等价，但不做 `toLowerCase`。
 * `withUnigrams=true` 时按字位补 CJK 单字，供 `case_sensitive` 行级判定使用。
 */
export function tokenizePreservingCase(text: string, withUnigrams = false): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const run = match[0];
    tokens.push(...(CJK_RUN.test(run) ? cjkTokens(run, withUnigrams) : [run]));
  }
  return tokens;
}
