/**
 * 标题单行限长截断与可见截断标记：供大纲行、search 锚点行与 section 元数据共用。
 */
import { CONFIG } from "../../config.js";
import { cpExceeds, takeChars } from "./codePoints.js";

/** 按码位闸值生成的可见截断标记后缀（入口匹配可通过 stripTruncMark 剥除） */
export function truncMark(limit: number): string {
  return `...(over ${limit} code points; truncated)`;
}

/** 按码位截断超长标题并追加同族可见标记（默认使用 CONFIG.outlineLineMaxChars） */
export function truncateHeading(title: string, limit: number = CONFIG.outlineLineMaxChars): string {
  if (!cpExceeds(title, limit)) return title;
  return `${takeChars(title, limit)}${truncMark(limit)}`;
}
