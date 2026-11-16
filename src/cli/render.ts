/**
 * 响应包装 → 终端文本（DESIGN 20261114_配套CLI与MCP能力对齐 §4：只剥 JSON 的皮）。
 *
 * 只做**取值**，不重算、不改写、不重排任何业务量：目录行、正文、命中文本都是
 * `handleOutline` / `handleSection` / `handleSearch` 已经产出的那几段字符串，CLI 一个字也不动。
 * 这是验收 8「内容形态与 MCP 逐字一致」（三条全等断言）能成立的前提。
 *
 * `payload` 在 `Envelope` 里是 `unknown`（MCP 侧 wire 字段本就按工具而异），故取值一律走防御式读取：
 * 形态不符时返回 null，由调用方按"内部形态异常"处理，绝不抛异常（AGENTS.md §4 降级路径不抛异常）。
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
 * 一窗目录的文本（DESIGN §4.2：原样打印 `payload.structure.outline`）。
 * 续读游标只用于 stderr 诊断，不进 stdout——它是元数据，而 stdout 只放内容。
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
 * 章节正文（DESIGN §4.3：原样打印 `payload.content`）。
 * `next_content_offset` 只供 stderr 报续读位，绝不混进 stdout。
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
 * 命中清单（DESIGN §4.4：原样打印 `payload.results`，含其中已有的命中行与锚点行形态）。
 * 不重排成 `行号: 文本`——那是重新设计格式，§7 明令不做。
 *
 * `total_hits` / `shown_hits` 必须是数字：这两个字段决定"零命中"该不该走退出码 1，
 * 缺失时若静默折成 0，一次 payload 形态漂移就会被伪装成"搜索无命中"（2026-11-14 审查返修）。
 * 与其它访问器一致——形态不符即返回 null，由调用方按内部形态异常处理。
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
 * 交付文本的最终字节：内容原样，仅在末尾补一个换行（管道工具的通行约定：`head`/`grep` 依赖
 * 行终止符）。CLI 只写 stdout，调用方若要存文件就重定向这一份字节，故这里的换行策略
 * 同时决定终端输出与重定向文件的形态。
 *
 * 末尾不补多余空行、不加分隔线、不加横幅（DESIGN §4.6）。文本为空时返回空串：
 * 零命中与空文档都是"没有内容可打印"，不是"打印一个换行"。
 */
export function composeOutput(text: string): string {
  if (text.length === 0) return "";
  return text.endsWith("\n") ? text : `${text}\n`;
}
