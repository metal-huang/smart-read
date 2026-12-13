import { describe, expect, it } from "vitest";
import { adaptDiagForCli } from "../../src/cli/diag.js";

describe("adaptDiagForCli：翻译 MCP 术语同时保护用户原文", () => {
  it("翻译普通诊断中的 MCP 工具名与参数名", () => {
    const msg =
      "Copyable coordinates: section_line=1 or section_line=9. Use smart_read_section with start_from_line=12, content_offset=40, doc_version mismatch";
    const out = adaptDiagForCli(msg);
    expect(out).toBe(
      "Copyable coordinates: --line 1 or --line 9. Use smart-read <file> --line <N> with --start-from-line 12, --content-offset 40, --doc-version mismatch",
    );
  });

  it("保护文件路径中包含 MCP 工具名或参数名的子串", () => {
    const msg =
      'No section in /tmp/smart_read_section.md matches heading "Intro". Copyable coordinates: section_line=1';
    const out = adaptDiagForCli(msg);
    expect(out).toContain("/tmp/smart_read_section.md");
    expect(out).toContain("--line 1");
    expect(out).not.toContain("section_line=1");
  });

  it("保护 Windows 路径与含括号的路径", () => {
    const msg = "File not found: D:\\docs\\doc_version\\foo(1).md (check section_line)";
    const out = adaptDiagForCli(msg);
    expect(out).toContain("D:\\docs\\doc_version\\foo(1).md");
    expect(out).toContain("(check --line)");
  });

  it("保护双引号与单引号内的章节标题、查询词与参数样例", () => {
    const msg =
      "No section in /tmp/a.md matches heading \"limit=1 and doc_version notes\" or 'smart_read_section'. Try section_line=3";
    const out = adaptDiagForCli(msg);
    expect(out).toContain('"limit=1 and doc_version notes"');
    expect(out).toContain("'smart_read_section'");
    expect(out).toContain("Try --line 3");
  });

  it("平衡括号解析 smart_read_section(...)，不因路径含括号截断留残片", () => {
    const msg =
      'Read preamble with smart_read_section(section_line=1, path="/tmp/foo(1).md", doc_version="abcdef123456") — done.';
    const out = adaptDiagForCli(msg);
    expect(out).toBe("Read preamble with smart-read <file> --line 1 — done.");
  });

  it("不改写引号内部出现的 smart_read_section(...) 字面量", () => {
    const msg = 'Query "smart_read_section(section_line=1)" had no hits; check smart_read_outline';
    const out = adaptDiagForCli(msg);
    expect(out).toContain('"smart_read_section(section_line=1)"');
    expect(out).toContain("check smart-read <file>");
  });
});
