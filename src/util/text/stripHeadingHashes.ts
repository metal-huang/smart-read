/** 剥除已知 AST 标题文本行首的 ATX 井号与紧随空白（等价于 `^#+\s*`，零正则）。 */
const WHITESPACE_RE = /\s/;

export function stripHeadingHashes(title: string): string {
  let i = 0;
  while (i < title.length && title[i] === "#") i++;
  if (i === 0) return title;
  while (i < title.length && WHITESPACE_RE.test(title[i])) i++;
  return title.slice(i);
}
