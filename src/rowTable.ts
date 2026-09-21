/**
 * 表格型负载的行式编码（设计 M2.5 §10 裁定 12④）：CSV 行式内嵌于 payload 的字符串字段。
 *
 * 动机是实测的"JSON 键名税"：大纲条目每节约 171 精确 token，其中约 90 字符是逐条重复的键名，
 * 而它指向的正文可能只有 13 个字符——导航比领土贵十倍。行式编码把键名摊成一次表头，
 * **列序即 schema**（表头行自带，Agent 读一次就会读全部）。转义按 RFC 4180：字段含
 * 逗号 / 双引号 / CR / LF 时整字段加引号、内部双引号成对加倍——标题是用户内容，必须假设它脏。
 */
import { CONFIG } from "./config.js";

export type RowValue = string | number | null | undefined;

export interface RowColumn<T> {
  /** 表头名（行式里的列名，JSON 形态下不出现） */
  header: string;
  get: (item: T) => RowValue;
}

export interface RowTable<T> {
  encoding: "rows" | "json";
  /** encoding=rows 时为 CSV 文本（首行表头）；json 时为原对象数组 */
  value: string | T[];
}

/** RFC 4180：仅在必要时加引号，内部双引号翻倍 */
export function escapeCsvField(field: string): string {
  return /[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
}

function toField(raw: RowValue): string {
  return raw === null || raw === undefined ? "" : String(raw);
}

/**
 * 条目数达到阈值才走行式（裁定 12④：20 行以下 JSON 更省心）。
 * 阈值判断用**整表规模**而非单窗规模，否则同一份大纲的末页会突然换成 JSON，Agent 要处理两种形态。
 */
export function renderRowTable<T>(items: T[], columns: RowColumn<T>[], totalRows: number): RowTable<T> {
  if (totalRows < CONFIG.rowTableMinRows) return { encoding: "json", value: items };
  const lines = [columns.map((c) => escapeCsvField(c.header)).join(",")];
  for (const item of items) {
    lines.push(columns.map((c) => escapeCsvField(toField(c.get(item)))).join(","));
  }
  return { encoding: "rows", value: lines.join("\n") };
}
