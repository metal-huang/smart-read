/**
 * 测试侧的 RFC 4180 读取器：产品端只写行式不读行式（读的是 Markdown），
 * 但行式负载的转义必须由"消费方视角"验证一遍——这里就是那个消费方。
 * `outlineEntries()` 再把两种载体归一化成同一种条目对象，让断言不必关心对方是 CSV 还是 JSON。
 */
import type { OutlineEntry } from "../../src/types.js";

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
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

/** 列序与 `src/router.ts` 的 OUTLINE_COLUMNS 一致——两载体必须给出同一份信息的两种表述 */
export function outlineEntries(structure: {
  presentation: { encoding: "rows" | "json" };
  tree: unknown;
}): OutlineEntry[] {
  if (structure.presentation.encoding !== "rows") return structure.tree as OutlineEntry[];
  const [header, ...body] = parseCsv(structure.tree as string);
  if (!header) return [];
  const col = (row: string[], name: string): string => row[header.indexOf(name)] ?? "";
  return body.map((row) => ({
    section_id: col(row, "section_id"),
    title: col(row, "title"),
    level: Number(col(row, "level")),
    line_range: [Number(col(row, "line_start")), Number(col(row, "line_end"))] as [number, number],
    token_estimate: Number(col(row, "tokens")),
    summary_preview: col(row, "preview"),
    children_count: Number(col(row, "children_count")),
  }));
}
