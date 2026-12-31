/**
 * 词法切分的共享正则常量：CJK run 与全量 token 正则。
 */

/** CJK 连续字符段（带 u 标志按码位匹配） */
export const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
/**
 * 全量 token 正则：拉丁字母/数字/下划线连串 + CJK 连串。
 * 含大写 A-Z 以支持保留大小写切词；大小写不敏感路径在匹配前先 `toLowerCase()`。
 */
export const TOKEN_RE = /[a-zA-Z0-9_]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
