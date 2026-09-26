/**
 * 测试侧的两种读取器。
 * 一、RFC 4180 读取器：产品端只写行式不读行式（大纲读的是 Markdown 目录），
 * 但行式负载的转义必须由"消费方视角"验证一遍——这里就是那个消费方（`src/rowTable.ts` 的读者）。
 * 二、目录行读取器（裁定 20）：把 `structure.outline` 的 Markdown 行还原成条目对象，
 * 让断言不必关心尾注语法。注意**还原是有损的**：`section_id` 与正文首行根本不出网，
 * 规模是缩写值（`2.6k` 还原成 2600），因此这三个字段不可用于精确断言。
 */
import type { OutlineEntry } from "../../src/types.js";

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** 大纲那一行的尾注（裁定 20 的三列 + 批 B 裁定 4 的可选 tags）。**从行尾往前剥最后一段**：
 * 标题里带多像尾注的东西（哪怕连著两段）都能完整还原——这条性质由 outlineRender 单测钉住（DESIGN §11 待办 9）。
 * tags 字符类取 `[^\]]`：词表出自 tokenizer（`[a-z0-9_]` 与 CJK），不可能含 `]`，
 * 这道收紧同时挡住了"tags 段贪吃标题里的 `{...} [...]`"那类歧义。
 * 已知反例（2026-09-26 审查记档）：标题里同时有"伪装尾注 + 未闭合的 `[`"且条目真带 tags 时
 * （如标题 `## P {1-2 0 3} [x`），非贪婪 title 会提前收口、tags 段吞过真尾注——只影响本测试读取器
 * （生产端从不回读大纲行），遇到请改标题，不为它加语法。 */
const OUTLINE_LINE =
  /^(?<title>.*?) \{(?<start>\d+)-(?<end>\d+) (?<children>\d+) (?<scale>[\d.]+k?)\}(?: \[(?<tags>[^\]]*)\])?$/;

/** 尾注里的规模是缩写值：`2.6k` → 2600、`400` → 400（不可用于精确断言） */
function parseScale(text: string): number {
  return text.endsWith("k") ? Math.round(Number(text.slice(0, -1)) * 1000) : Number(text);
}

/**
 * 把大纲还原成条目数组。三种历史/在用的载体都接：
 * `markdown`（裁定 20 后唯一的大纲载体，读 `outline`）、`rows`（行式 CSV，读 `tree`）、`json`（同字段数组）。
 * markdown 分支按**裁定 21 开关关态**读（一行一条）；开态下叶子节多一行，谁要用这个读者读开态得先扩它。
 */
export function outlineEntries(structure: {
  presentation: { encoding: string };
  outline?: string;
  tree?: unknown;
}): OutlineEntry[] {
  if (structure.presentation.encoding === "markdown") {
    const text = structure.outline ?? "";
    if (text.trim().length === 0) return [];
    return text.split("\n").map((line) => {
      const got = OUTLINE_LINE.exec(line)?.groups;
      if (!got) throw new Error(`大纲行不符合 {起-止 子节数 规模} 尾注格式：${JSON.stringify(line)}`);
      return {
        section_id: "",
        title: got.title,
        level: /^#+/.test(got.title) ? got.title.match(/^#+/)![0].length : 0,
        line_range: [Number(got.start), Number(got.end)] as [number, number],
        token_estimate: parseScale(got.scale),
        summary_preview: "",
        preview_line: 0,
        children_count: Number(got.children),
        // 词表词不可能含 ", "，直接切（还原有损：tags 截断与词频序以外的信息本来就不可见）
        tags: got.tags === undefined || got.tags === "" ? [] : got.tags.split(", "),
      };
    });
  }
  const tree = structure.tree as OutlineEntry[] | string;
  if (typeof tree !== "string") return tree;
  const [header, ...body] = parseCsv(tree);
  if (!header) return [];
  const col = (row: string[], name: string): string => row[header.indexOf(name)] ?? "";
  return body.map((row) => ({
    section_id: col(row, "section_id"),
    title: col(row, "title"),
    level: Number(col(row, "level")),
    line_range: [Number(col(row, "line_start")), Number(col(row, "line_end"))] as [number, number],
    token_estimate: Number(col(row, "tokens")),
    summary_preview: col(row, "preview"),
    preview_line: 0,
    children_count: Number(col(row, "children_count")),
    tags: [],
  }));
}

/** 大纲载体的原文（体积类断言用：只比大纲这一块文本，不算信封与元信息） */
export function outlineWire(structure: {
  presentation: { encoding: string };
  outline?: string;
  tree?: unknown;
}): string {
  if (structure.presentation.encoding === "markdown") return structure.outline ?? "";
  return typeof structure.tree === "string" ? structure.tree : JSON.stringify(structure.tree ?? []);
}
