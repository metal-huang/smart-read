/**
 * 开发侧共享的两种读取器（tests 与 bench 两个消费方；原 `tests/helpers/csv.ts`，2026-10-06 按 G22 回写搬到中立位置）。
 * 一、RFC 4180 读取器（`parseCsv`）：行式 CSV 的通用解析，现作为目录行读取器的内部引擎——
 * 历史语义曾是 `src/rowTable.ts` 行式输出的消费方，该编码器 2026-10-09 已随裁定删除。
 * 二、目录行读取器（裁定 20）：把 `structure.outline` 的 Markdown 行还原成条目对象，
 * 让断言不必关心尾注语法。注意**还原是有损的**：`section_id` 不出网，规模是缩写值（`2.6k` 还原成 2600）；
 * 开态（裁定 21）下叶子节的正文首行与它的行号随 `- ` 追加行出网，读者把它归回上一条。
 */
import type { OutlineEntry } from "../src/types.js";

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
 * （如标题 `## P {1-2 0 3} [x`），非贪婪 title 会提前收口、tags 段吞过真尾注——只影响本读取器
 * （生产端从不回读大纲行），遇到请改标题，不为它加语法。 */
const OUTLINE_LINE =
  /^(?<title>.*?) \{(?<start>\d+)-(?<end>\d+) (?<children>\d+) (?<scale>[\d.]+k?)\}(?: \[(?<tags>[^\]]*)\])?$/;

/** 开态追加行（裁定 21）：`- 正文首行前 40 字… {那句话自己的行号}`，归属上一条目录行。
 * 文本段要求非空白起头（索引期 preview 已 trim）：`-  ` 双空格前缀直接不认——那是对外形态的偏差，不是可读变体。 */
const FIRST_LINE_ROW = /^- (?<text>\S.*) \{(?<line>\d+)\}$/;

/** 尾注里的规模是缩写值：`2.6k` → 2600、`400` → 400（不可用于精确断言） */
function parseScale(text: string): number {
  return text.endsWith("k") ? Math.round(Number(text.slice(0, -1)) * 1000) : Number(text);
}

/**
 * 把大纲还原成条目数组。三种历史/在用的载体都接：
 * `markdown`（裁定 20 后唯一的大纲载体，读 `outline`）、`rows`（行式 CSV，读 `tree`）、`json`（同字段数组）。
 * markdown 分支两态都接（裁定 21）：关态一行一条；开态叶子节的 `- ` 追加行归到上一条，
 * 该条的 `summary_preview` / `preview_line` 由追加行还原（省略号截断痕迹仍在，精确断言照旧别用它比全文）。
 */
export function outlineEntries(structure: {
  presentation: { encoding: string };
  outline?: string;
  tree?: unknown;
}): OutlineEntry[] {
  if (structure.presentation.encoding === "markdown") {
    const text = structure.outline ?? "";
    if (text.trim().length === 0) return [];
    const entries: OutlineEntry[] = [];
    for (const line of text.split("\n")) {
      const got = OUTLINE_LINE.exec(line)?.groups;
      if (got) {
        entries.push({
          section_id: "",
          title: got.title,
          level: /^#+/.test(got.title) ? got.title.match(/^#+/)![0].length : 0,
          line_range: [Number(got.start), Number(got.end)] as [number, number],
          size_bytes: parseScale(got.scale),
          summary_preview: "",
          preview_line: 0,
          children_count: Number(got.children),
          // 词表词不可能含 ", "，直接切（还原有损：tags 截断与词频序以外的信息本来就不可见）
          tags: got.tags === undefined || got.tags === "" ? [] : got.tags.split(", "),
        });
        continue;
      }
      const firstLine = FIRST_LINE_ROW.exec(line)?.groups;
      const last = entries.at(-1);
      if (firstLine && last) {
        last.summary_preview = firstLine.text;
        last.preview_line = Number(firstLine.line);
        continue;
      }
      throw new Error(`大纲行不符合 {起-止 子节数 规模} 尾注格式：${JSON.stringify(line)}`);
    }
    return entries;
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
    size_bytes: Number(col(row, "bytes")),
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
