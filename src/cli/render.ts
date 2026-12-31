/**
 * 响应包装 → 终端文本（只剥去 JSON 信封，保持正文与 MCP payload 逐字一致）。
 *
 * 只做取值，不重算、不改写、不重排任何业务内容：目录行、正文、命中文本均原样透传
 * `handleOutline` / `handleSection` / `handleSearch` 的产出。
 *
 * `payload` 在 `Envelope` 里是 `unknown`，取值一律走防御式读取：
 * 形态不符时返回 null，由调用方按内部形态异常处理，不抛异常。
 */
import type { Envelope } from "../types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** payload 上的嵌套取值：任一层不是对象即返回 undefined */
function at(envelope: Envelope, ...keys: string[]): unknown {
  let cursor: unknown = envelope.payload;
  for (const key of keys) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

/**
 * 一窗目录的文本（原样输出 `payload.structure.outline`）。
 * 续读游标只用于 stderr 诊断，不进 stdout。
 */
export interface OutlineWindowText {
  text: string;
  truncated: boolean;
  nextFromLine: number | null;
}

export function outlineWindowText(envelope: Envelope): OutlineWindowText | null {
  const structure = at(envelope, "structure");
  if (!isRecord(structure) || typeof structure.outline !== "string") return null;
  const next = structure.next_outline_from_line;
  return {
    text: structure.outline,
    truncated: structure.truncated === true,
    nextFromLine: typeof next === "number" ? next : null,
  };
}

/**
 * 章节正文（原样输出 `payload.content`）。
 * `next_content_offset` 只供 stderr 报续读位，不混进 stdout。
 */
export interface SectionText {
  content: string;
  truncated: boolean;
  nextOffset: number | null;
}

export function sectionText(envelope: Envelope): SectionText | null {
  const content = at(envelope, "content");
  if (typeof content !== "string") return null;
  const next = at(envelope, "next_content_offset");
  return {
    content,
    truncated: at(envelope, "truncated") === true,
    nextOffset: typeof next === "number" ? next : null,
  };
}

/**
 * 命中清单（原样输出 `payload.results`，保留命中行与锚点行格式）。
 *
 * `total_hits` / `shown_hits` 必须是数字：这两个字段决定零命中是否走退出码 1，
 * 缺失时不能静默折成 0（否则 payload 形态异常会被伪装成搜索无命中），一律返回 null。
 */
export interface SearchText {
  text: string;
  totalHits: number;
  shownHits: number;
  truncated: boolean;
}

export function searchText(envelope: Envelope): SearchText | null {
  const text = at(envelope, "results");
  if (typeof text !== "string") return null;
  const total = at(envelope, "total_hits");
  const shown = at(envelope, "shown_hits");
  if (typeof total !== "number" || typeof shown !== "number") return null;
  return {
    text,
    totalHits: total,
    shownHits: shown,
    truncated: at(envelope, "truncated") === true,
  };
}

/**
 * 交付文本的最终字节：内容原样，仅在末尾补一个换行（管道工具 `head`/`grep` 依赖行终止符）。
 *
 * 末尾不补多余空行、不加分隔线或横幅。文本为空时返回空串：
 * 零命中与空文档不额外打印空行。
 */
export function composeOutput(text: string): string {
  if (text.length === 0) return "";
  return text.endsWith("\n") ? text : `${text}\n`;
}
