/**
 * 结构保真单测（设计 M2.5 §6 D1–D4）：title 逐字取原文行、slug 仍用纯文本、
 * 文档头不产章节且行号不错位、preview 跳过围栏取第一个段落。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { indexSections } from "../../src/pipeline/sectionIndexer.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const SRC = readFileSync(`${FIXTURES}title-fidelity.md`, "utf8");
const LINES = SRC.split("\n");
/** 某原文行的真实行号（1-based）；找不到即 fixture 被改坏，让断言直接炸在这里 */
const lineOf = (text: string): number => {
  const i = LINES.indexOf(text);
  if (i === -1) throw new Error(`fixture 里找不到行：${text}`);
  return i + 1;
};

const parse = parseStructure(SRC);
const { roots, index } = indexSections(parse);
const byId = (id: string) => {
  const node = index.get(id);
  if (!node) throw new Error(`缺少节点 ${id}（现有：${[...index.keys()].join(", ")}）`);
  return node;
};

describe("D3 文档头（frontmatter）", () => {
  it("不产生章节、不污染 id", () => {
    expect(roots.map((r) => r.title)).toEqual(["# 第一章 架构总览", "Setext 一级标题"]);
    for (const id of index.keys()) {
      expect(id).not.toMatch(/title|date|部署手册|2026-09-14|owner/);
    }
  });

  it("顶层标量键值进 frontmatter，空值与嵌套结构不进", () => {
    expect(parse.frontmatter).toEqual({
      title: "部署手册",
      date: "2026-09-14",
      tags: "[ops, mcp]",
      draft: "false",
    });
  });

  it("名片区原文逐字留存（不含分隔线），键值挑不出的嵌套条目靠它兜底", () => {
    expect(parse.frontmatterRaw).toBe(
      "title: 部署手册\ndate: 2026-09-14\ntags: [ops, mcp]\ndraft: false\nowner:\n  name: 张三",
    );
  });

  it("文档头占用的行不计入正文块，line_range 与真实行号对齐", () => {
    expect(byId("s-第一章-架构总览").lineRange[0]).toBe(lineOf("# 第一章 架构总览"));
    expect(byId("s-setext-一级标题").lineRange[0]).toBe(lineOf("Setext 一级标题"));
    // 首节起始行必须落在文档头之后
    expect(byId("s-第一章-架构总览").lineRange[0]).toBeGreaterThan(8);
  });
});

describe("D1/D2 title 逐字保真", () => {
  it("ATX 标题：title 与原文行全等", () => {
    expect(byId("s-第一章-架构总览").title).toBe("# 第一章 架构总览");
  });

  it("setext 标题：title 取文本行，不含 ===== 标记行（D2）", () => {
    const node = byId("s-setext-一级标题");
    expect(node.title).toBe("Setext 一级标题");
    expect(node.level).toBe(1);
    expect(node.lineRange[1]).toBeGreaterThanOrEqual(lineOf("====="));
  });

  it("行内标记与 ATX 闭合井号原样保留（保真含瑕疵是有意行为）", () => {
    const node = byId("s-第一章-架构总览--含粗体与行内代码的标题");
    expect(node.title).toBe("## 含**粗体**与`行内代码`的标题 ##");
  });

  it("emoji 标题：title 逐字（含 emoji），id 用纯文本 slug", () => {
    const node = byId("s-setext-一级标题--表情-标题");
    expect(node.title).toBe("### 表情🚀标题");
  });

  it("title 与 slug 职责分离：同一标题的 id 不含行内标记字符", () => {
    const id = "s-第一章-架构总览--含粗体与行内代码的标题";
    expect(index.has(id)).toBe(true);
    expect(id).not.toMatch(/[*`#]/);
  });
});

describe("D4 preview 取第一个段落", () => {
  it("正文以代码块开头时，preview 不是围栏标记", () => {
    const node = byId("s-第一章-架构总览--含粗体与行内代码的标题");
    expect(node.preview.startsWith("```")).toBe(false);
    expect(node.preview).toBe("这段是代码块之后的第一个段落，大纲 preview 应当取它而不是围栏标记。");
  });

  it("节内无段落时退回首个非空行（D4 的回退分支，按裁定原样取行）", () => {
    const { roots: r2 } = indexSections(parseStructure("# 甲\n\n```ts\nconst a = 1;\n```\n\n## 乙\n\n内容。\n"));
    expect(r2[0]!.children[0]!.preview).toBe("内容。");
    // 整节只有代码块：没有段落可取，回退到首个非空行——就是围栏标记，此为裁定写明的兜底而非缺陷
    const only = indexSections(parseStructure("# 甲\n\n```\ncode\n```\n"));
    expect(only.roots[0]!.preview).toBe("```");
  });
});
