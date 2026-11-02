/**
 * 响应包装印刷层单测（2026-10-07 台账 P2 #2/#16）：
 * - displayPath 的平台闸：win32 反斜杠转正斜杠（反斜杠照抄回请求是非法 JSON 转义）；POSIX 原样印
 *   （反斜杠是合法文件名字符，转换会把 `a\b.md` 错印成 `a/b.md`——响应包装正常、路径错误的安静失败）。
 *   两分支都靠显式传 platform 钉住，与运行机器无关——POSIX 上集成测试抓不住这条（恒等变换）。
 * - unfoldHint 的 outline_from_line 半截必须带 doc_version：server schema 对它挂了「doc_version 必填」
 *   的 refine，漏戳就是照抄必 -32602 的废提示。证伪：摘掉 unfoldHint 里第二个 stamp，本用例即红。
 */
import { describe, expect, it } from "vitest";
import { displayPath, unfoldHint } from "../../src/envelope.js";

describe("displayPath（路径印刷安全化，仅 win32 转换）", () => {
  it("win32：反斜杠一律转正斜杠", () => {
    expect(displayPath("D:\\docs\\x.md", "win32")).toBe("D:/docs/x.md");
  });
  it("POSIX：反斜杠是合法文件名字符，原样印——`a\\b.md` 不得错印成 `a/b.md`", () => {
    expect(displayPath("/tmp/a\\b.md", "linux")).toBe("/tmp/a\\b.md");
    expect(displayPath("/tmp/a\\b.md", "darwin")).toBe("/tmp/a\\b.md");
  });
  it("缺省 platform 取 process.platform", () => {
    expect(displayPath("x\\y.md")).toBe(process.platform === "win32" ? "x/y.md" : "x\\y.md");
  });
});

describe("unfoldHint（折叠展开指示）", () => {
  it("section 与 outline_from_line 两条指示都带 doc_version（漏戳照抄必 -32602）", () => {
    const hint = unfoldHint("D:\\x.md", "v123");
    expect(hint).toContain('outline_from_line=<next_window_first_start_line>, doc_version="v123"');
    expect(hint.match(/doc_version=/g)).toHaveLength(2);
  });
  it("无戳可印时两条指示都不带 doc_version（与 stamp() 既有形态一致）", () => {
    expect(unfoldHint("/tmp/x.md")).not.toContain("doc_version");
  });
});
