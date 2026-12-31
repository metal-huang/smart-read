/**
 * 标题解析与匹配：标题形态归一、自印尾注/序号剥除与定位消歧。
 */
import { CONFIG } from "../config.js";
import { displayPath } from "../util/path/displayPath.js";
import { truncateHeading } from "../util/text/truncateHeading.js";
import { ordinalSuffix, stripPrintedOrdinal, stripTruncMark } from "./outlineRender.js";
import { nearestNode, sectionAtLine } from "./treeNav.js";
import type { IndexedNode, ParsedDoc, SectionArgs } from "../types.js";

/** 空白字符判定集合（避免用正则匹配行首井号结构） */
const SPACE_CHARS = new Set([" ", "\t", "\n", "\r", "\v", "\f"]);

/** 只剥"`#` 串后紧跟空白"的行首 ATX 标记；剥不动就原样返回（保留 `#define 用法` 等文本性井号） */
function stripMarker(t: string): string {
  let i = 0;
  while (i < t.length && t[i] === "#") i++;
  if (i === 0 || i >= t.length || !SPACE_CHARS.has(t[i])) return t;
  while (i < t.length && SPACE_CHARS.has(t[i])) i++;
  return t.slice(i).trim();
}

/**
 * 标题的两种形态：`text` 为摘掉截断尾巴后的原样行，`stripped` 为去掉行首 ATX 标记后的纯标题文字。
 * 只认 "`#` 串后紧跟空白" 以避免误削 `#define 用法` 等文本性井号。
 */
function headingForms(raw: string): { text: string; stripped: string } {
  const t = stripTruncMark(raw.trim()).trim();
  return { text: t, stripped: stripMarker(t) };
}

/**
 * 从目录行最外层往里逐层剥除自印格式（尾注/tags → 同名节显示序号 → 截断标记），产出备选匹配形态。
 * `plain`（仅剥尾注后的原题）排在带序号形态之前：当真标题本身以 ` (n)` 结尾时优先逐字命中真标题，
 * 避免被误剥到重复组第 n 节。调用方先原样匹配、全落空后才使用本函数。
 */
function peeledHeadingForms(raw: string): Array<{ text: string; ordinal: number | null }> {
  const tail = stripPrintedTail(raw);
  const bases = tail !== null ? [tail, raw.trim()] : [raw.trim()];
  const withOrdinal: Array<{ text: string; ordinal: number | null }> = [];
  const plain: Array<{ text: string; ordinal: number | null }> = [];
  for (const base of bases) {
    const { text, ordinal } = stripPrintedOrdinal(base);
    if (ordinal === null) continue;
    withOrdinal.push({ text, ordinal });
    // 序号之前可能压着截断标记（`标题...(over N code points; truncated) (2)`），一并剥掉再比
    const untruncated = stripTruncMark(text).trim();
    if (untruncated !== text.trim() && untruncated !== "") withOrdinal.push({ text: untruncated, ordinal });
  }
  // plain 先试：能逐字命中真标题时优先归属真标题
  for (const base of bases) plain.push({ text: base, ordinal: null });
  return [...plain, ...withOrdinal];
}

/** 摘除目录行末尾自印的 ` [tags]` 段（段内再出现 `]` 则不视为自印格式） */
function stripTrailingTags(text: string): { text: string; stripped: boolean } {
  if (text.endsWith("]")) {
    const open = text.lastIndexOf("[");
    if (open > 0 && text[open - 1] === " " && !text.slice(open + 1, -1).includes("]")) {
      return { text: text.slice(0, open - 1), stripped: true };
    }
  }
  return { text, stripped: false };
}

/**
 * 提取目录行尾注 `{起-止 子节数 规模}` 中的起始行（其后可能跟 ` [tags]`）；无自印尾注返回 undefined。
 * 整行照抄时尾注行号是真实源坐标，剥层重对时优先按它做精确对位。
 */
function printedTailStartLine(raw: string): number | undefined {
  // 印刷端按 "标题 → 尾注 → tags" 拼装，倒序先摘 tags 段
  const t = stripTrailingTags(raw.trim()).text.trim();
  if (!t.endsWith("}")) return undefined;
  const open = t.lastIndexOf("{");
  if (open <= 0 || t[open - 1] !== " ") return undefined;
  const inner = t.slice(open + 1, -1);
  if (!PRINTED_NOTE_INNER.test(inner)) return undefined;
  return Number(inner.slice(0, inner.indexOf("-")));
}

/** 节点侧的 `stripped` 按 `level` 剥对应个数的井号（mdast 提供的真值层级，不在字符串上重猜结构） */
function nodeForms(node: IndexedNode): { text: string; stripped: string } {
  const text = stripTruncMark(node.title.trim()).trim();
  const marker = "#".repeat(node.level);
  const stripped = text.startsWith(marker) ? text.slice(marker.length).trimStart() : text;
  return { text, stripped };
}

export const nodeHeading = (node: IndexedNode): string => nodeForms(node).stripped;

/** 失败/提示文案里回声节标题的统一限长，防止超长标题撑大错误与通知文本 */
export const echoTitle = (text: string): string => truncateHeading(text, CONFIG.sectionMetaTitleChars);

const nodeDisplayTitle = (node: IndexedNode): string =>
  echoTitle(nodeHeading(node)) + ordinalSuffix(node.meta.titleOrdinal ?? 1);

const headingLabel = (node: IndexedNode): string => `"${nodeDisplayTitle(node)}" at line ${node.lineRange[0]}`;

/** 可抄坐标串：只印 `section_line=N`（结束行非入参，仅用于目录尾注展示） */
const copyableRanges = (nodes: IndexedNode[], limit: number): string =>
  [...nodes]
    .sort((a, b) => a.lineRange[0] - b.lineRange[0])
    .slice(0, limit)
    .map((n) => `section_line=${n.lineRange[0]}`)
    .join(" or ");

/** 目录行自印尾注内芯格式：`起-止 子节数 UTF-8字节数` */
const PRINTED_NOTE_INNER = /^\d+-\d+ \d+ \d+$/;

/**
 * 剥掉目录行尾自印的 ` {起-止 子节数 规模}` 尾注与可选 ` [tags]`。
 * 倒序先剥 tags 再剥尾注；格式不严格匹配时不改动原串，返回 null 表示无需重对。
 */
function stripPrintedTail(raw: string): string | null {
  const afterTags = stripTrailingTags(raw.trim());
  let t = afterTags.text;
  let stripped = afterTags.stripped;
  if (t.endsWith("}")) {
    const open = t.lastIndexOf("{");
    if (open > 0 && t[open - 1] === " " && PRINTED_NOTE_INNER.test(t.slice(open + 1, -1))) {
      t = t.slice(0, open - 1);
      stripped = true;
    }
  }
  const bare = t.trim();
  return stripped && bare !== "" ? bare : null;
}

/** 标题三级比对：整行照抄 → 仅标题文字 → 前缀匹配（适配截断显示的超长标题） */
function matchByHeading(nodes: IndexedNode[], want: { text: string; stripped: string }): IndexedNode[] {
  const forms = (n: IndexedNode): string[] => {
    const have = nodeForms(n);
    return [have.text, have.stripped];
  };
  const same = (n: IndexedNode): boolean => forms(n).includes(want.text);
  const titled = (n: IndexedNode): boolean => forms(n).includes(want.stripped);
  const forward = (n: IndexedNode): boolean =>
    forms(n).some((have) => have.startsWith(want.text) || have.startsWith(want.stripped));
  const whole = nodes.filter(same);
  if (whole.length > 0) return whole;
  const byTitle = nodes.filter(titled);
  if (byTitle.length > 0) return byTitle;
  return nodes.filter(forward);
}

/** 反向命中（抄回来的比目录印出的更长）只进候选、不直接读，避免误读近似名章节 */
function headingCandidates(nodes: IndexedNode[], want: { text: string; stripped: string }): IndexedNode[] {
  const limit = CONFIG.headingCandidateMax;
  const reverse = nodes.filter((n) => {
    const have = nodeForms(n);
    return want.text.startsWith(have.text) || want.stripped.startsWith(have.stripped);
  });
  const pool = reverse.length > 0 ? reverse : nodes.filter((n) => nodeHeading(n).includes(want.stripped));
  return pool.slice(0, limit);
}

/** 多解时用行号严格就近消歧；无法唯一消歧时返回原清单供回候选 */
function disambiguate(picked: IndexedNode[], line: number | undefined): IndexedNode[] {
  if (picked.length < 2 || line === undefined) return picked;
  const byDistance = [...picked].sort((a, b) => Math.abs(a.lineRange[0] - line) - Math.abs(b.lineRange[0] - line));
  const nearest = byDistance[0];
  const runnerUp = byDistance[1];
  return Math.abs(nearest.lineRange[0] - line) < Math.abs(runnerUp.lineRange[0] - line) ? [nearest] : picked;
}

/** 按自印序号消歧：仅保留 `titleOrdinal` 相等的节点；无该次序时返回空数组触发查无 */
function byOrdinal(picked: IndexedNode[], ordinal: number): IndexedNode[] {
  return picked.filter((n) => (n.meta.titleOrdinal ?? 1) === ordinal);
}

const byLineAsc = (nodes: IndexedNode[]): IndexedNode[] => [...nodes].sort((a, b) => a.lineRange[0] - b.lineRange[0]);

/**
 * 校验尾注行号命中的节点标题在剥除自印序号后是否与整行标题逐字相等。
 * 刻意不用前缀匹配，防止重复组第 n 节被真标题 `标题 (n)` 抢走。
 */
function printedTitleAgrees(node: IndexedNode, tail: string): boolean {
  const have = nodeForms(node);
  const { text: bare } = stripPrintedOrdinal(tail.trim());
  const want = headingForms(bare);
  return [have.text, have.stripped].some((h) => h === want.text || h === want.stripped);
}

/**
 * 剥自印层后重对（第四级匹配）：
 * 1. 若带自印尾注起始行且唯一命中、标题逐字一致，直接确定该节；
 * 2. 否则逐层剥尾注 / 显示序号 / 截断标记后按标题重对，带序号时按次序过滤并按行号就近消歧。
 */
function matchPeeled(
  nodes: IndexedNode[],
  raw: string,
  line: number | undefined,
): { picked: IndexedNode[]; effective: { text: string; stripped: string } } | null {
  // 整行尾注坐标优先
  const tailStart = printedTailStartLine(raw);
  if (tailStart !== undefined) {
    const atTail = nodes.filter((n) => n.lineRange[0] === tailStart);
    const tail = stripPrintedTail(raw);
    if (atTail.length === 1 && tail !== null && printedTitleAgrees(atTail[0], tail)) {
      return { picked: atTail, effective: headingForms(tail) };
    }
  }
  // 逐层剥自印格式后按标题重对
  for (const peeled of peeledHeadingForms(raw)) {
    const reWant = headingForms(peeled.text);
    if (reWant.stripped === "") continue;
    let rePicked = matchByHeading(nodes, reWant);
    if (rePicked.length === 0) continue;
    if (peeled.ordinal !== null) rePicked = byOrdinal(rePicked, peeled.ordinal);
    if (rePicked.length === 0) continue;
    return { picked: disambiguate(rePicked, line), effective: reWant };
  }
  return null;
}

/** 按标题定位：前三级原样匹配全落空后，才剥自印尾注/tags/显示序号重跑匹配 */
export function resolveByHeading(
  p: ParsedDoc,
  nodes: IndexedNode[],
  args: SectionArgs,
): { node?: IndexedNode; miss?: string } {
  const want = headingForms(args.heading!);
  if (want.stripped === "")
    return {
      miss: "heading is empty: copy the title text from an outline row (ATX # markers are optional), or use section_line=<start_line>",
    };
  let effective = want;
  let picked = disambiguate(matchByHeading(nodes, effective), args.section_line);
  if (picked.length === 0) {
    // 先原样对、全落空才剥了重对，保证真标题恰好撞尾注格式时原样优先命中自己
    const peeled = matchPeeled(nodes, args.heading!, args.section_line);
    if (peeled !== null) {
      effective = peeled.effective;
      picked = peeled.picked;
    }
  }
  if (picked.length === 0) {
    const near = headingCandidates(nodes, want);
    return {
      miss: `No section in ${displayPath(p.absPath)} matches heading "${echoTitle(want.stripped)}".${
        near.length > 0 ? ` Similar candidates: ${byLineAsc(near).map(headingLabel).join("; ")}.` : ""
      } Copyable coordinates from the first outline entries: ${copyableRanges(byLineAsc(nodes), 3)}. Copy one coordinate, or fetch the outline again`,
    };
  }
  if (picked.length > 1) {
    // 候选按行号升序，避免自底向上装配的索引产生倒序清单
    const listed = byLineAsc(picked);
    return {
      miss: `Heading "${echoTitle(effective.stripped)}" matched ${listed.length} candidate sections in ${displayPath(p.absPath)}: ${listed
        .slice(0, CONFIG.headingCandidateMax)
        .map(headingLabel)
        .join(
          "; ",
        )}. Also pass the outline row's start line (section_line=…) to disambiguate; the server will not guess`,
    };
  }
  return { node: picked[0] };
}

/** 按行号定位（无第二定位凭据可对账） */
export function resolveByLine(p: ParsedDoc, nodes: IndexedNode[], line: number): { node?: IndexedNode; miss?: string } {
  const node = sectionAtLine(p.roots, line);
  if (node) return { node };
  // 落空仅可能为首标题前空白、超出全文或降级段组缝隙；回带最近一节的可抄坐标
  const near = nearestNode(nodes, line);
  return {
    miss: near
      ? `Line ${line} is outside every section range in ${displayPath(p.absPath)} (${p.lineStarts.length} lines total). The nearest section is "${echoTitle(nodeHeading(near))}"; copy section_line=${near.lineRange[0]} (its range is lines ${near.lineRange[0]}-${near.lineRange[1]}), or fetch the outline again`
      : `No content can be located at line ${line}: ${displayPath(p.absPath)} has no locatable sections (${p.lineStarts.length} lines total); fetch the outline again`,
  };
}

/**
 * 校验传入坐标与定位到的章节范围是否一致：
 * 不一致时仍照读当前节，由 `coordinateDriftNotice` 在 notices 中声明当前范围。
 */
export function mismatchedCoordinate(args: SectionArgs, start: number, end: number): string | undefined {
  const line = args.section_line;
  if (line !== undefined && (line < start || line > end)) return `line ${line}`;
  if (args.heading !== undefined && line !== undefined && line !== start) return `line ${line}`;
  return undefined;
}

export function coordinateDriftNotice(node: IndexedNode, wrong: string, versionSkipped: boolean): string {
  // 仅真实戳比对一致时才声明文件版本未变；跳过比对（unverified）时只报当前范围
  const versionClause = versionSkipped
    ? "doc_version was not compared"
    : "the file version is unchanged because doc_version matches the current version";
  const [start, end] = node.lineRange;
  return `The supplied coordinate (${wrong}) does not match this section's current coordinates (${versionClause}): "${echoTitle(nodeHeading(node))}" now spans lines ${start}-${end}; content was read anyway`;
}
