/**
 * 大纲呈现与翻页（设计 M2.5 §4.2；裁定 7 确定性翻页、裁定 11 先折叠后截窗、裁定 3 折叠由评分驱动，
 * 另加规模触发面：目录大到翻不完时先给前两层骨架，2026-09-22 裁定）。
 *
 * 管线固定为两段：`render(评分, 标题树) → 呈现序列` → `paginate(序列, 双闸, 起始行)`。
 * 呈现序列是**文档序前序遍历的扁平条目列表**，层级由 `level` 显式表达而非嵌套 children——
 * 嵌套结构切窗会出现"父在窗外、子无归属"的不可表达情形，扁平切片则让
 * 「各窗拼接 = 完整呈现序列」成为平凡事实。
 *
 * **对外载体是 Markdown 目录行**（裁定 20，见 `outlineLine`）：层级由标题原文自带的井号表达。
 * 开关（裁定 21）打开时，叶子节在目录行之后**另起一行**给该节正文首行前 40 字，
 * 行末带**那句话自己的行号**（与标题行尾注的整节范围各管各的，2026-09-24 补判④）。
 *
 * 截窗按裁定 22 的两道闸、先到先停：主闸是字节（`Buffer.byteLength` 精确算，折算估算不再参与封顶），
 * 次闸是目录文本的**物理行**数（开关打开时一节占两行就算两行的额度）。翻页游标
 * `outline_from_line` **就是源文件行号、从 1 数**（裁定 22⑤：「序位」这个概念已取消，
 * 下钻入口与翻页游标因此是同一个坐标系）。
 *
 * 折叠是纯变换（同输入同序列、不改文档、不引入状态），且**只改默认呈现、不移除访问路径**：
 * 被折叠的深层靠父节点的 `children_count` 表意，展开路径 = `smart_read_section(被折叠行的行号, depth=1)`。
 */
import { CONFIG } from "../config.js";
import type { IndexedNode, OutlineEntry, Presentation, RenderedOutline, StructureScore } from "../types.js";

export type { OutlineEntry, RenderedOutline } from "../types.js";

/** 本窗交付内容 */
export interface OutlineWindow {
  entries: OutlineEntry[];
  truncated: boolean;
  /** 下一窗第一条的起始行（源文件行号，1 基）；null = 已到序列末尾 */
  next_outline_from_line: number | null;
  /** 还差多少条没给（裁定 22③：怕丢尾巴用数字解决，不学"保头保尾丢中间"） */
  remaining_entries: number;
}

/** 双闸预算。字节闸由调用方从主闸里扣掉响应包装其余开销后传入，见 router 的"回校一次" */
export interface OutlineLimits {
  maxBytes: number;
  maxLines: number;
}

/**
 * section 响应 children 数组的唯一条目形状；outline 用同一形状试算折叠例外。
 * 2026-11-27：`section_id` 从 wire 移除（DESIGN 去掉wire上的section_id）。本形状是**纯 wire 形状**——
 * 内部结构（`IndexedNode` / `OutlineEntry`）仍带 `id` / `section_id`，两者不可混为一谈：
 * 这里的字段集就是 `readSection` 与 `childrenWouldTruncate` 实际序列化出去的东西。
 */
export interface SectionChildWire {
  line: number;
  title: string;
  size_bytes: number;
  omitted: boolean;
}

export interface SectionChildrenWindow<T extends SectionChildWire = SectionChildWire> {
  children: T[];
  total: number;
  truncated: boolean;
  /**
   * 试算时先撞的闸：`both` = 同一条 child 让字节与码元同时越线（两闸在同一加法处一起触顶，
   * 无从区分先后，如实标 both，不硬报 bytes）。
   */
  limitedBy: "count" | "bytes" | "codepoints" | "both" | null;
}

/**
 * section 与 outline 共用的直接子节多闸（2026-11-17 起 children 预算改字节 + 码元双闸）：
 * 按文档序逐条试加，条数、实际出网数组的 UTF-8 字节或 Unicode 码点先超即停（先撞先停）。
 * 字节与码元各自计量后判定「实际先撞的那个」，两者同时越线时标 `both`。
 * 试算恒把 omitted 置 false（不短于 true 的 JSON 形态），实际交付仍保留调用方传入的真值。
 */
export function capSectionChildren<T extends SectionChildWire>(children: readonly T[]): SectionChildrenWindow<T> {
  const delivered: T[] = [];
  const measured: SectionChildWire[] = [];
  let limitedBy: SectionChildrenWindow<T>["limitedBy"] = null;
  for (const child of children) {
    if (delivered.length >= CONFIG.sectionChildrenMaxCount) {
      limitedBy = "count";
      break;
    }
    const conservative = { ...child, omitted: false };
    const trial = [...measured, conservative];
    const serialized = JSON.stringify(trial);
    const bytesOver = Buffer.byteLength(serialized, "utf8") > CONFIG.sectionChildrenMaxBytes;
    const codepointsOver = Array.from(serialized).length > CONFIG.sectionChildrenMaxCodepoints;
    if (bytesOver || codepointsOver) {
      limitedBy = bytesOver && codepointsOver ? "both" : bytesOver ? "bytes" : "codepoints";
      break;
    }
    delivered.push(child);
    measured.push(conservative);
  }
  return {
    children: delivered,
    total: children.length,
    truncated: delivered.length < children.length,
    limitedBy,
  };
}

function toEntry(node: IndexedNode, tags: readonly string[]): OutlineEntry {
  return {
    // 内部结构保留 id（tags 键、去重、draft 内部对账都用它）；它不进 wire：`outlineLine` 只印标题+尾注+tags
    section_id: node.id,
    title: node.title,
    level: node.level,
    line_range: node.lineRange,
    size_bytes: node.sizeBytes,
    summary_preview: node.preview,
    preview_line: node.previewLine,
    children_count: node.children.length,
    // 同名节显示序号（2026-11-22 DESIGN §三）：真源在索引器，缺省 1 = 不印后缀
    title_ordinal: node.meta.titleOrdinal ?? 1,
    tags: [...tags],
  };
}

/**
 * 折叠线：目录大到翻不完（2026-09-22 裁定"先给骨架"）。
 * 2026-10-16 改判：评分触发的稀疏档折叠退役——结构质量评分降为实验性旁路观察（默认关），
 * 语言不变性验证实证四指标对中文/混排文档系统性失准，文本统计量不再否决真实标题结构。
 * @returns 保留层数（嵌套深度，根为 1）；null = 不折叠
 */
function foldLine(_score: StructureScore | undefined, totalEntries: number, degraded: boolean): number | null {
  if (degraded) return null; // 降级模式本就是平铺段落组，折无可折
  const huge = totalEntries > CONFIG.outlineSkeletonEntryThreshold;
  return huge ? CONFIG.outlineFoldKeepLevels : null;
}

/** 与 section 出网条目完全同形的保守试算（omitted=false），供折叠例外复用同一双闸。
 * 2026-11-27：wire 形状去掉 `section_id` 后这里同步去掉——双闸量的是**实际出网字节**，
 * 试算形状若比真实形状胖，闸值就会与 `capSectionChildren` 的实际行为分叉。 */
function childrenWouldTruncate(node: IndexedNode): boolean {
  const children = node.children.map((child) => ({
    line: child.lineRange[0],
    title: truncateHeading(child.title, CONFIG.sectionMetaTitleChars),
    size_bytes: child.sizeBytes,
    omitted: false,
  }));
  return capSectionChildren(children).truncated;
}

/**
 * 文档序前序遍历的扁平序列。超过折叠线的子树默认不呈现，但任一会在 section 截短直接子节的父节，
 * 其全部直接子节例外进入序列；每个后代父节独立再判，不整棵展开。不可见父节也继续遍历，避免更深层超宽节失联。
 */
function flatten(roots: IndexedNode[], keepLevels: number | null, tags: ReadonlyMap<string, string[]>): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const walk = (nodes: IndexedNode[], depth: number, forcedByParent: boolean): void => {
    for (const node of nodes) {
      const visible = keepLevels === null || depth <= keepLevels || forcedByParent;
      if (visible) out.push(toEntry(node, tags.get(node.id) ?? []));
      walk(node.children, depth + 1, keepLevels !== null && childrenWouldTruncate(node));
    }
  };
  walk(roots, 1, false);
  return out;
}

/**
 * 折叠 + 档位 + 正文首行开关，产出呈现序列。
 * @param totalBytes 全文 UTF-8 字节数，用于判断"导航是否比正文还贵"（裁定 12③；E1 换字节口径）
 * @param present.degraded 降级模式的段落组列表本身就是平铺形态（设计 §5.2-5）
 * @param present.firstLineInToc 裁定 21 的开关：真源在 config，由调用方传入以便两态都能测
 * @param present.firstLineChars 首行截断长度（必传，2026-10-06 缺陷 1 修复）：compact 满配成本判据
 *   与渲染截断都用它——曾是带 CONFIG 兜底的默认参数，"漏传"与"故意用默认"不可分辨，
 *   建缓存支因此静默回退 40 长达十天（同一 bug 的第二次断链）
 * @param tagsBySection tags（节 id → 词表，DESIGN 20261009 裁定 T1）；缺省 = 无 tags（测试与旧调用点两态）
 */
export function renderOutline(
  roots: IndexedNode[],
  score: StructureScore | undefined,
  totalBytes: number,
  present: { degraded: boolean; firstLineInToc: boolean; firstLineChars: number },
  tagsBySection?: ReadonlyMap<string, string[]>,
): RenderedOutline {
  const { degraded, firstLineInToc: firstLineOn, firstLineChars } = present;
  const totalEntries = countNodes(roots);
  const keepLevels = foldLine(score, totalEntries, degraded);
  const full = flatten(roots, keepLevels, tagsBySection ?? new Map());
  const folded = keepLevels !== null && full.length < totalEntries;
  // compact 档由密度触发，与评分无关：wide 型"结构好但导航贵"也必须瘦身。
  // 判据用**满配成本**（含每节那句正文首行），否则降档后成本变低会自我豁免。
  // 开关关时它瘦的那句话根本不出网，还报 compact 就是假话 ⇒ 该档只在开态可达（2026-09-24 补判③）
  const fullCost = full.reduce(
    (sum, e) => sum + Buffer.byteLength(outlineBlock(e, firstLineChars).join("\n"), "utf8"),
    0,
  );
  const compact =
    firstLineOn && !degraded && !folded && totalBytes > 0 && fullCost > totalBytes * CONFIG.outlineCompactOverheadRatio;
  const form: Presentation["form"] = degraded || folded ? "flattened" : compact ? "compact" : "tree";
  const entries = full.map((e) => ({
    ...e,
    // 只有叶子节给那句话：有子节的节其首行往往就是第一个子节的标题，重复且无导航价值（裁定 12②沿用）；
    // compact 档把它整句收掉——那是这一档如今唯一可瘦之物（裁定 12③）
    summary_preview: firstLineOn && !compact && e.children_count === 0 ? e.summary_preview : "",
  }));

  return {
    entries,
    totalEntries,
    presentation: {
      form,
      folded_below_level: folded ? keepLevels : null,
      // 裁定 20：大纲只有一种载体。rows/json 仍在枚举里，是给列表类负载（将来的 search）留的
      encoding: "markdown",
    },
  };
}

/**
 * 规模段直印 UTF-8 字节数（2026-10-09 开发者拍板：k 缩写形废止）——盲测实证真 Agent 会猜错
 * `2.6k` 的单位（猜成千字符），缩写省下的两三个字符买不回单位歧义；全仓与 E1 后一把尺一致。
 * 精确值同源：尾注印的就是 size_bytes 本身。
 */

/**
 * 同名节显示序号（2026-11-22 DESIGN 高重复标题文档适配 §三）：同一父节下同一标题文本的第 2 个起，
 * 在**显示标题**后印 ` (n)`；第 1 个不印（普通文档因此逐字节不变）。
 *
 * 序号是**印刷层**产物，不是标题的一部分：`title` 元数据、匹配用的原文标题、内部 `section_id`
 * 都不变（2026-11-27 起 wire 已不带 `section_id`）。
 * 它是自印格式，所以剥自印尾巴（裁定 27 第四级）时与尾注、tags 一并剥掉——本文件同时是
 * 印刷与剥除两端的唯一定义处（`stripPrintedOrdinal`），两侧格式不可能各走一路。
 */
export function ordinalSuffix(ordinal: number): string {
  return ordinal >= 2 ? ` (${ordinal})` : "";
}

/** 自印序号段的形态：` (2)`、` (30)`——空白 + 圆括号 + 纯数字 */
const ORDINAL_HEAD = " (";
const ORDINAL_TAIL = ")";

/**
 * 剥掉标题末尾的自印序号（与 `stripTruncMark` / `stripPrintedTail` 同族：只剥我们自己印的格式）。
 * `ordinal` 回带剥下来的那个数，调用方据此按出现次序消歧；没剥到即 null，原文一个字符都不动。
 * 只认 ≥2 的序号——第 1 个从不印后缀，`(1)` 不是我们的产品，剥了就是改写调用方的输入。
 */
export function stripPrintedOrdinal(raw: string): { text: string; ordinal: number | null } {
  if (!raw.endsWith(ORDINAL_TAIL)) return { text: raw, ordinal: null };
  const head = raw.lastIndexOf(ORDINAL_HEAD);
  if (head === -1) return { text: raw, ordinal: null };
  const digits = raw.slice(head + ORDINAL_HEAD.length, raw.length - ORDINAL_TAIL.length);
  if (digits.length === 0) return { text: raw, ordinal: null };
  for (const c of digits) {
    if (c < "0" || c > "9") return { text: raw, ordinal: null };
  }
  const ordinal = Number(digits);
  if (ordinal < 2) return { text: raw, ordinal: null };
  const text = raw.slice(0, head);
  return text.trim() === "" ? { text: raw, ordinal: null } : { text, ordinal };
}

/** 按码位取前 n 个字符（标题与正文首行都可能含 emoji 代理对，不按 UTF-16 码元切半） */
function takeChars(text: string, n: number): string {
  const chars = Array.from(text);
  return chars.length > n ? chars.slice(0, n).join("") : text;
}

/**
 * 裁定 22⑥ 的截断标记：砍了要看得见，后缀里的数字就是闸值本身。
 * 2026-10-09 台账 P1-11 起按闸值参数化——section 元数据（sectionMetaTitleChars）与
 * section_path（sectionPathMaxChars）用各自的闸，标记同族。抄回来的标题可能带着这个尾巴，
 * 入口匹配先剥（见 stripTruncMark / router 的 headingForms）。
 */
function truncMark(limit: number): string {
  return `...(over ${limit} code points; truncated)`;
}

/** 大纲行闸值的截断标记（裁定 22⑥ 的原始形态，存量引用保持不变） */
export const LINE_TRUNC_MARK = truncMark(CONFIG.outlineLineMaxChars);

const TRUNC_MARK_HEAD = "...(over ";
const TRUNC_MARK_TAIL = " code points; truncated)";

/**
 * 摘掉同族截断标记尾巴（任意闸值）：`...(over N code points; truncated)`（原中文形 `...(超 N 字符已截)`），N 必须全数字，对不上就一个字符都不动
 * （真标题恰好以这种尾巴结尾时原样优先，与裁定 27「先原样对、全落空才剥」同族保护）。
 * 判定对象是我们自己印的标记而非 Markdown 结构，且不用正则——门禁盯的结构片段一个不沾。
 */
export function stripTruncMark(raw: string): string {
  if (!raw.endsWith(TRUNC_MARK_TAIL)) return raw;
  const head = raw.lastIndexOf(TRUNC_MARK_HEAD);
  if (head === -1) return raw;
  const digits = raw.slice(head + TRUNC_MARK_HEAD.length, raw.length - TRUNC_MARK_TAIL.length);
  if (digits.length === 0) return raw;
  for (const c of digits) {
    if (c < "0" || c > "9") return raw;
  }
  return raw.slice(0, head);
}

/**
 * 大纲行的对外载体（裁定 20）：`标题原文 {起-止 子节数 规模}`，尾注后再跟补充线索词 tags
 * `[npm, install, 配置]`（正文里超出标题的词，top 5 / 每个 ≤20 码位 / 按词频降序；
 * 数据源与语义见 DESIGN 20261009 tags切词策略可插拔）。
 * **井号来自原文**——D1 逐字保真之后 `title` 本身就含源文件的 `#`，此处不再按 level 合成，
 * 于是层级列整列免掉，且这一行逐字等于源文件那一行（setext 标题因此不带井号，按裁定不补）。
 * 单行限长（裁定 22⑥）：标题超 `outlineLineMaxChars` 才动手——**2000 字符以内仍逐字**，只砍超出的部分，
 * 且砍了要看得见（后缀自带闸值）。尾注永远完整：里面装着这一节的入口，砍它等于把门一起拆了。
 * 这是 D1 逐字保真唯一的例外（整行因此最多比闸值多出"标记 + 尾注"那几十字符）。
 */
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

export function outlineLine(entry: OutlineEntry): string {
  const [start, end] = entry.line_range;
  const tags = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
  const note = ` {${start}-${end} ${entry.children_count} ${entry.size_bytes}}${tags}`;
  // 同名节显示序号（2026-11-22 DESIGN §三）：第 2 个起印在标题后、尾注前；第 1 个与普通节逐字节不变
  return truncateHeading(entry.title) + ordinalSuffix(entry.title_ordinal) + note;
}

/** 开关打开时追加的那一行：`- 正文首行前 N 字… {那句话自己的行号}`（裁定 21 细节①② + 补判④） */
function firstLineRow(entry: OutlineEntry, maxChars: number): string {
  const text = takeChars(entry.summary_preview, maxChars);
  const clipped = Array.from(entry.summary_preview).length > maxChars ? `${text}…` : text;
  return `- ${clipped} {${entry.preview_line}}`;
}

/** 一个条目渲染出的物理行：标题行；开关开态且该条给了正文首行时再多一行 */
function outlineBlock(entry: OutlineEntry, maxChars: number): string[] {
  const line = outlineLine(entry);
  return entry.summary_preview.length > 0 ? [line, firstLineRow(entry, maxChars)] : [line];
}

/** 本窗的目录文本（文档序；开关关时一行一条，开态下叶子节占两行） */
export function renderOutlineLines(entries: OutlineEntry[], firstLineChars: number): string {
  return entries.flatMap((e) => outlineBlock(e, firstLineChars)).join("\n");
}

/**
 * 一条目录块的字节与物理行数。字节按**渲染出的行**用 Buffer.byteLength 精确算（裁定 22 换口径，
 * E1 起响应包装与节级规模同走这一把字节尺）。每行各多算一个换行字节，整窗保守多算 1 字节。
 */
function blockFootprint(entry: OutlineEntry, firstLineChars: number): { bytes: number; lines: number } {
  const block = outlineBlock(entry, firstLineChars);
  return {
    bytes: block.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0),
    lines: block.length,
  };
}

/**
 * 序列上的确定性滑动窗口，两闸先到先停（裁定 22）。
 * @param fromLine 续读游标 = **源文件行号**（1 基，裁定 22⑤）：从起始行 ≥ 它的第一条开始给，
 *                 缺省即从头给。落在某节中间的行号会跳过该节（它印在更早的那行上），不回退重复交付。
 * 首条无条件交付（序列非空时窗口至少 1 条），保证游标单调前进、续读不死锁。
 */
export function paginateOutline(
  entries: OutlineEntry[],
  fromLine: number | undefined,
  limits: OutlineLimits,
  firstLineChars: number,
): OutlineWindow {
  let start = entries.length; // fromLine 越过所有起始行 ⇒ 空窗（router 报 notice，不报错）
  for (let i = 0; i < entries.length; i++) {
    if (fromLine === undefined || entries[i].line_range[0] >= fromLine) {
      start = i;
      break;
    }
  }
  let bytes = 0;
  let lines = 0;
  let end = start;
  while (end < entries.length) {
    const cost = blockFootprint(entries[end], firstLineChars);
    const over = bytes + cost.bytes > limits.maxBytes || lines + cost.lines > limits.maxLines;
    if (end > start && over) break;
    bytes += cost.bytes;
    lines += cost.lines;
    end++;
  }
  const truncated = end < entries.length;
  return {
    entries: entries.slice(start, end),
    truncated,
    next_outline_from_line: truncated ? entries[end].line_range[0] : null,
    remaining_entries: entries.length - end,
  };
}

function countNodes(nodes: IndexedNode[]): number {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
}
