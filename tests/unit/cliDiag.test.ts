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

  it("英文撇号（section's / Bob's）不阻塞后续 smart_read_section(...) 或 doc_version 翻译", () => {
    const msg1 =
      'The section\'s preamble can be read with smart_read_section(section_line=1, path="/tmp/a.md", doc_version="abc")';
    expect(adaptDiagForCli(msg1)).toBe("The section's preamble can be read with smart-read <file> --line 1");

    const msg2 =
      "The supplied coordinate (line 99) does not match this section's current coordinates (doc_version was not compared): \"Bob's Notes\" now spans lines 1-5; content was read anyway";
    const out2 = adaptDiagForCli(msg2);
    expect(out2).toContain("(--doc-version was not compared)");
    expect(out2).toContain('"Bob\'s Notes"');

    const msg3 = "It's missing section_line=1 because file's missing";
    expect(adaptDiagForCli(msg3)).toBe("It's missing --line 1 because file's missing");
  });

  it("保护路径中含撇号或空格的未加引号文件路径", () => {
    const msg1 = "File not found or inaccessible: /tmp/bob's-doc_version.md. Check section_line=1";
    const out1 = adaptDiagForCli(msg1);
    expect(out1).toContain("/tmp/bob's-doc_version.md");
    expect(out1).toContain("Check --line 1");

    const spacePath = "D:/My Docs/my doc_version smart_read_section.md";
    const msg2 = `No section in ${spacePath} matches heading "Intro". Copyable coordinates: section_line=1`;
    const out2 = adaptDiagForCli(msg2, [spacePath]);
    expect(out2).toContain(spacePath);
    expect(out2).toContain("--line 1");
    expect(out2).not.toContain("section_line=1");
  });

  it("不将已移除的 MCP 专属参数 frontmatter_raw / include_hints 改写成不存在的 CLI 旗标", () => {
    const msg = "Pass case_sensitive for exact case; frontmatter_raw and include_hints are MCP-only";
    const out = adaptDiagForCli(msg);
    expect(out).toBe("Pass --case-sensitive for exact case; frontmatter_raw and include_hints are MCP-only");
  });

  it("调用方路径原文含 smart_read_section(...) 时先保护路径，不被调用表达式改写损坏", () => {
    const path = "dir/a smart_read_section(section_line=9).md";
    const out = adaptDiagForCli(`Cannot read ${path} because it is locked`, [path]);
    expect(out).toBe(`Cannot read ${path} because it is locked`);
    const mixed = adaptDiagForCli(`Cannot read ${path}; retry with smart_read_section(section_line=9).`, [path]);
    expect(mixed).toContain(path);
    expect(mixed).toContain("smart-read <file> --line 9");
  });

  it("path= 紧贴含空格的精确路径时，路径原文不被调用改写吞掉", () => {
    const path = "/tmp/a smart_read_section(section_line=9).md";
    const out = adaptDiagForCli(`path=${path}; retry smart_read_section(section_line=3)`, [path]);
    expect(out).toContain(path);
    expect(out).toContain("smart-read <file> --line 3");
    expect(out).not.toContain("--line 9.md");
  });

  it("翻译 rank=bm25 与 rank=structure，并保护引号与路径中的同名片段", () => {
    const out = adaptDiagForCli('Retry with rank=structure or rank=bm25; keep "rank=bm25" and /tmp/rank=bm25.md');
    expect(out).toBe('Retry with --rank structure or --rank bm25; keep "rank=bm25" and /tmp/rank=bm25.md');
  });
});
