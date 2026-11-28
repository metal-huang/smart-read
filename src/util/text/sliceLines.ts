/**
 * 行区间切片（纯函数）：按 `buildLineStarts` 产出的行起点数组，取 [startLine, endLine] 的源串
 * （1-based，两端含）。供 O(1) 行切片，末尾换行/回车一并去掉以保持拼接可控。
 *
 * 被 search（命中行渲染、锚点行）与 pipeline（索引、正文读取）两层共用，故下沉到 util/text。
 */

export function sliceLines(
  source: string,
  lineStarts: number[],
  startLine: number, // 1-based inclusive
  endLine: number, // 1-based inclusive
): string {
  const startOffset = lineStarts[startLine - 1] ?? source.length;
  let endOffset: number;
  if (endLine >= lineStarts.length) {
    endOffset = source.length;
  } else {
    endOffset = lineStarts[endLine] ?? source.length;
    // 去掉末尾换行符（保持拼接可控）
    if (source[endOffset - 1] === "\n") endOffset--;
    if (source[endOffset - 1] === "\r") endOffset--;
  }
  return source.slice(startOffset, endOffset);
}
