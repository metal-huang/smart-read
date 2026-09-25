/** 按码位取前 n 个字符（标题/正文可能含 emoji 代理对，不按 UTF-16 码元切半）；是否追加省略号由调用方决定 */
export function takeChars(text: string, n: number): string {
  const chars = Array.from(text);
  return chars.length > n ? chars.slice(0, n).join("") : text;
}
