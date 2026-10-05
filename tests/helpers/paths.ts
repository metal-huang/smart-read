/**
 * hint 印刷口径（2026-10-05 反斜杠静默无响应条）：hint 里的路径一律正斜杠。
 * Windows 上 fileURLToPath 给的反斜杠路径，断言 hint 内容前统一过这把尺。
 */
export const forwardSlash = (p: string): string => p.replace(/\\/g, "/");
