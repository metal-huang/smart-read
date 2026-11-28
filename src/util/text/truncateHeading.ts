/**
 * 标题单行限长的截断与截断标记（裁定 22⑥）：被 search（命中锚点行）与 pipeline（目录行、
 * 元数据）两层共用，故下沉到 util/text。截断标记同族——大纲行、section 元数据、section_path
 * 用各自的闸值，标记形态一致。剥标记（`stripTruncMark`）留在 outlineRender（只服务其自印格式）。
 */
import { CONFIG } from "../../config.js";

/**
 * 裁定 22⑥ 的截断标记：砍了要看得见，后缀里的数字就是闸值本身。
 * 2026-10-09 台账 P1-11 起按闸值参数化——section 元数据（sectionMetaTitleChars）与
 * section_path（sectionPathMaxChars）用各自的闸，标记同族。抄回来的标题可能带着这个尾巴，
 * 入口匹配先剥（见 stripTruncMark / router 的 headingForms）。
 */
export function truncMark(limit: number): string {
  return `...(over ${limit} code points; truncated)`;
}

/**
 * 标题单行限长（裁定 22⑥）：超出即截并加后缀。大纲行与 search 锚点共用同一把尺子（默认
 * outlineLineMaxChars）——锚点行由此与目录行逐字可比对（2026-09-26 审查返修：锚点此前印未截断
 * 全文标题）。2026-10-09 台账 P1-11 起闸值做成参数：section 响应的标题类元数据走
 * `sectionMetaTitleChars` 的独立限长，截断标记同族（`truncMark`），入口匹配照样能剥。
 */
export function truncateHeading(title: string, limit: number = CONFIG.outlineLineMaxChars): string {
  const chars = Array.from(title);
  if (chars.length <= limit) return title;
  return `${chars.slice(0, limit).join("")}${truncMark(limit)}`;
}
