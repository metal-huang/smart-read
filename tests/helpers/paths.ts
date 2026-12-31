/**
 * 路径印刷口径助手：
 * - forwardSlash（2026-10-05 反斜杠静默无响应条）：hint 里的路径一律正斜杠。Windows 上
 *   fileURLToPath 给的反斜杠路径，断言 hint 内容前统一过这把尺。
 * - expectDisplayPath（2026-10-09 台账 P2尾巴③）：错误文案印出的路径必须过 displayPath——
 *   win32 反斜杠转正斜杠（照抄回请求是非法 JSON 转义）；POSIX 原样（反斜杠是合法文件名
 *   字符，转换即错印）。displayPath 两分支自身的钉子在 tests/unit/envelope.test.ts；
 *   本助手钉各案发点确实过了它：任一平台上印出的都是 displayPath 形态，win32 上额外钉死
 *   反斜杠原形不得裸印。
 */
import { expect } from "vitest";
import { displayPath } from "../../src/util/path/displayPath.js";

export const forwardSlash = (p: string): string => p.replace(/\\/g, "/");

export function expectDisplayPath(text: string, raw: string): void {
  expect(text).toContain(displayPath(raw));
  if (process.platform === "win32" && raw.includes("\\")) {
    expect(text).not.toContain(raw);
  }
}
