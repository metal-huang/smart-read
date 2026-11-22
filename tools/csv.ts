/**
 * 开发侧共享的大纲条目还原器（tests 与 bench 两个消费方；原 `tests/helpers/csv.ts`，2026-10-06 按 G22 回写搬到中立位置）。
 * 职能：把 `structure.outline` 的 Markdown 目录行（裁定 20，唯一大纲载体）还原成条目对象，
 * 让断言不必关心尾注语法。注意**还原是有损的**：`section_id` 不出网，规模自 2026-10-09 起是直印字节数（无缩写、可精确断言）；
 * 开态（裁定 21）下叶子节的正文首行与它的行号随 `- ` 追加行出网，读者把它归回上一条。
 * 历史：本文件曾配 RFC 4180 读取器（`parseCsv`）接行式 CSV 载体——那是 `src/rowTable.ts` 行式输出的消费端，
 * rowTable 2026-10-09 终拍删除后全仓零喂入，2026-10-12 随死代码清理一并删除（文件名是那段历史的残留）。
 */
import type { OutlineEntry } from "../src/types.js";

/** 大纲那一行的尾注（裁定 20 的三列 + 批 B 裁定 4 的可选 tags）。**从行尾往前剥最后一段**：
 * 标题里带多像尾注的东西（哪怕连著两段）都能完整还原——这条性质由 outlineRender 单测钉住（DESIGN §11 待办 9）。
 * tags 字符类取 `[^\]]`：词表出自 tokenizer（`[a-z0-9_]` 与 CJK），不可能含 `]`，
 * 这道收紧同时挡住了"tags 段贪吃标题里的 `{...} [...]`"那类歧义。
 * 已知反例（2026-09-26 审查记档）：标题里同时有"伪装尾注 + 未闭合的 `[`"且条目真带 tags 时
 * （如标题 `## P {1-2 0 3} [x`），非贪婪 title 会提前收口、tags 段吞过真尾注——只影响本读取器
 * （生产端从不回读大纲行），遇到请改标题，不为它加语法。 */
const OUTLINE_LINE =
  /^(?<title>.*?) \{(?<start>\d+)-(?<end>\d+) (?<children>\d+) (?<scale>\d+)\}(?: \[(?<tags>[^\]]*)\])?$/;

/** 开态追加行（裁定 21）：`- 正文首行前 40 字… {那句话自己的行号}`，归属上一条目录行。
 * 文本段要求非空白起头（索引期 preview 已 trim）：`-  ` 双空格前缀直接不认——那是对外形态的偏差，不是可读变体。 */
const FIRST_LINE_ROW = /^- (?<text>\S.*) \{(?<line>\d+)\}$/;

/**
 * 同名节显示序号（2026-11-22 DESIGN 高重复标题文档适配 §三）：第 2 个起标题后印 ` (n)`。
 * 还原时把它从 title 里摘出来单独记账——`title` 因此仍是原文标题，与 section 的 `title` 元数据同形。
 * 只认 ≥2 的纯数字：第 1 个从不印后缀，`(1)` 不是印刷层产物。
 *
 * **已知不可判定（2026-11-22 审查记录）**：真标题字面以 ` (n)` 结尾时（`## 步骤 (2)`），
 * 大纲行与"重复组第 2 个的显示序号"印出来逐字相同，**单看这一行无法区分**。还原器按"显示序号"处理，
 * 于是那种真标题的 `title` 会少一截尾巴。生产侧不受影响（`section_id`/`title` 元数据/匹配都走索引，
 * 不读本还原器，见 `router.printedTitleAgrees` 的逐字判定）；本文件只服务 tests/bench 的断言，
 * 要精确断真标题时请断大纲行原文或 `line_range`，别断这里的 `title`。
 */
function splitOrdinal(title: string): { title: string; ordinal: number } {
  const at = title.lastIndexOf(" (");
  if (at <= 0 || !title.endsWith(")")) return { title, ordinal: 1 };
  const digits = title.slice(at + 2, -1);
  if (digits.length === 0) return { title, ordinal: 1 };
  for (const c of digits) if (c < "0" || c > "9") return { title, ordinal: 1 };
  const ordinal = Number(digits);
  return ordinal >= 2 ? { title: title.slice(0, at), ordinal } : { title, ordinal: 1 };
}

/** 尾注里的规模：2026-10-09 起直印 UTF-8 字节数（k 缩写形废止），此处直接取数即可精确断言 */
function parseScale(text: string): number {
  return Number(text);
}

/**
 * 把 Markdown 大纲还原成条目数组。只接 markdown 载体（裁定 20 后唯一在用形态）；
 * 两态都接（裁定 21）：关态一行一条；开态叶子节的 `- ` 追加行归到上一条，
 * 该条的 `summary_preview` / `preview_line` 由追加行还原（省略号截断痕迹仍在，精确断言照旧别用它比全文）。
 */
export function outlineEntries(structure: { presentation: { encoding: string }; outline?: string }): OutlineEntry[] {
  if (structure.presentation.encoding !== "markdown")
    throw new Error(`outlineEntries 只接 markdown 载体（裁定 20），收到 ${structure.presentation.encoding}`);
  const text = structure.outline ?? "";
  if (text.trim().length === 0) return [];
  const entries: OutlineEntry[] = [];
  for (const line of text.split("\n")) {
    const got = OUTLINE_LINE.exec(line)?.groups;
    if (got) {
      const printed = splitOrdinal(got.title);
      entries.push({
        section_id: "",
        title: printed.title,
        level: /^#+/.test(printed.title) ? printed.title.match(/^#+/)![0].length : 0,
        line_range: [Number(got.start), Number(got.end)] as [number, number],
        size_bytes: parseScale(got.scale),
        summary_preview: "",
        preview_line: 0,
        children_count: Number(got.children),
        // 显示序号单列回带（2026-11-22）：title 仍是原文标题，序号是印刷层产物
        title_ordinal: printed.ordinal,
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

/** 大纲载体的原文（体积类断言用：只比大纲这一块文本，不算响应包装与元信息） */
export function outlineWire(structure: { presentation: { encoding: string }; outline?: string }): string {
  if (structure.presentation.encoding !== "markdown")
    throw new Error(`outlineWire 只接 markdown 载体（裁定 20），收到 ${structure.presentation.encoding}`);
  return structure.outline ?? "";
}
