/**
 * 文本码位工具：按码位切/数，绝不按 UTF-16 码元切半个字符。
 * 标题/正文可能含 emoji 代理对（Astral 字符占 2 个 UTF-16 码元），一律按码位处理。
 *
 * 跨层共享纯工具（search 与 pipeline 都向下依赖它），故下沉到 util/text 地基层。
 */

/** 按码位取前 n 个字符（不按 UTF-16 码元切半）；是否追加省略号由调用方决定。
 *  单遍 codePointAt 走位，零中间分配（旧实现 Array.from 物化整个数组，超长行上是纯浪费）。 */
export function takeChars(text: string, n: number): string {
  let i = 0;
  let cp = 0;
  while (i < text.length && cp < n) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    cp++;
  }
  return i >= text.length ? text : text.substring(0, i);
}

/** 码位数（零分配单遍；上下文行只要长度判定时用，不造数组） */
export function cpLength(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length;) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    n++;
  }
  return n;
}
