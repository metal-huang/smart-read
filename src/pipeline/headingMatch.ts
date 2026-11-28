/**
 * 纯标题解析/匹配（src 分层批 5a，2026-11-28）：标题形态归一、自印尾注/序号剥除与定位消歧。
 * 从 router.ts 纯机械搬出，函数体逐字未改。
 * 依赖面：types / config / util/text（truncateHeading）、同目录纯 helper（outlineRender 的印刷端剥除、
 * treeNav 的树导航），以及 envelope.ts 的纯函数 displayPath（既有先例：pipeline/formatDetector.ts 同样依赖它）。
 */
import { CONFIG } from "../config.js";
import { displayPath } from "../envelope.js";
import { truncateHeading } from "../util/text/truncateHeading.js";
import { ordinalSuffix, stripPrintedOrdinal, stripTruncMark } from "./outlineRender.js";
import { nearestNode, sectionAtLine } from "./treeNav.js";
import type { IndexedNode, ParsedDoc, SectionArgs } from "../types.js";

/** 空白字符判定用集合而不是正则：§2.3 的门禁规则会拦"行首井号"式正则，这里也就不留歧义 */
const SPACE_CHARS = new Set([" ", "\t", "\n", "\r", "\v", "\f"]);

/** 只剥"`#` 串后紧跟空白"这一种行首标记；剥不动就原样返回（`#define 用法` 那种文字性井号属于此类） */
function stripMarker(t: string): string {
  let i = 0;
  while (i < t.length && t[i] === "#") i++;
  if (i === 0 || i >= t.length || !SPACE_CHARS.has(t[i])) return t;
  while (i < t.length && SPACE_CHARS.has(t[i])) i++;
  return t.slice(i).trim();
}

/**
 * 标题的两种形态（裁定 24）。调用方抄回来的可能是**整行**（带 ATX 井号），也可能只是标题文字，
 * 两者必须等价——但只认"`#` 串后面紧跟空白"这一种标记（CommonMark 规定闭合井号前也要有空格），
 * 否则标题本身以 `#` 开头的那些（`#define 用法`）会被削掉一层，反过来又与别的节撞名。
 * `text` 是原样那一行，`stripped` 是去掉标记后的标题文字；截断尾巴先摘掉（抄回来的就是被截的样子）。
 */
function headingForms(raw: string): { text: string; stripped: string } {
  // 同族截断标记先摘（任意闸值：大纲行 2000、section 元数据 200、section_path 整链 2000——
  // 2026-10-09 台账 P1-11 起这三处都可能被抄回来）
  const t = stripTruncMark(raw.trim()).trim();
  return { text: t, stripped: stripMarker(t) };
}

/**
 * 标题的**剥自印层**候选（裁定 27 第四级 + 2026-11-22 DESIGN 高重复标题文档适配 §三）。
 * 从目录行最外层往里逐层剥我们自印的格式，每层产出一个可再比的形态：
 * ① 整行抄回来 ⇒ 先剥 ` [tags]` 与 `{起-止 子节数 规模}` 尾注（裁定 27）；
 * ② 再剥同名节显示序号 ` (n)`（第 2 个起才印），并把 n 带出去做出现次序消歧；
 * ③ 最后剥截断标记（超长标题被截后印的可见后缀）。
 *
 * **plain（剥尾注后的原题）排在带序号形态之前**（2026-11-22 审查返修）：真标题可以字面以
 * ` (n)` 结尾（`## 步骤 (2)`），同父又有重复组时，`步骤 (2)` 既可能是那节的**真名**、
 * 也可能是重复组第 2 个的**显示序号**。先试 plain：真标题节在那里逐字命中就落定；
 * plain 全落空才用带序号形态去认重复组。反过来的次序会让真标题被误剥到重复组第 n 节、静默无提示。
 *
 * 只产出**比原文短**的形态；调用方先原样对、全落空才用这一串（真标题恰好撞自印格式时原样优先）。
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
    // 序号之后可能还压着截断标记（`标题...(over N code points; truncated) (2)`）——一并剥掉再比
    const untruncated = stripTruncMark(text).trim();
    if (untruncated !== text.trim() && untruncated !== "") withOrdinal.push({ text: untruncated, ordinal });
  }
  // plain 先试：抄回来的原题若能逐字命中某节，那它更可能是真标题而不是"序号显示"
  for (const base of bases) plain.push({ text: base, ordinal: null });
  return [...plain, ...withOrdinal];
}

/**
 * 目录行尾注里印的起始行（裁定 27 的印刷格式：` {起-止 子节数 规模}`，其后可能还跟 ` [tags]`）。
 * 没带我们印的尾注即 undefined。**它是整行照抄时最权威的坐标**（裁定 24：尾注里的行号就是源文件
 * 真实印出的定位凭据），所以剥层重对时先拿它做一次精确对位，再谈"标题像不像"。
 */
function printedTailStartLine(raw: string): number | undefined {
  let t = raw.trim();
  // 印刷端按"标题 → 尾注 → tags"拼装（outlineRender.outlineLine），这里倒着先摘 tags 段
  if (t.endsWith("]")) {
    const open = t.lastIndexOf("[");
    if (open > 0 && t[open - 1] === " " && !t.slice(open + 1, -1).includes("]")) t = t.slice(0, open - 1).trim();
  }
  if (!t.endsWith("}")) return undefined;
  const open = t.lastIndexOf("{");
  if (open <= 0 || t[open - 1] !== " ") return undefined;
  const inner = t.slice(open + 1, -1);
  if (!PRINTED_NOTE_INNER.test(inner)) return undefined;
  return Number(inner.slice(0, inner.indexOf("-")));
}

/** 节点侧的 `stripped` 按 `level` 剥它该带的那几个井号——井号数是 mdast 给的真值，不在字符串上重猜结构 */
function nodeForms(node: IndexedNode): { text: string; stripped: string } {
  const text = stripTruncMark(node.title.trim()).trim();
  const marker = "#".repeat(node.level);
  const stripped = text.startsWith(marker) ? text.slice(marker.length).trimStart() : text;
  return { text, stripped };
}

export const nodeHeading = (node: IndexedNode): string => nodeForms(node).stripped;

/**
 * 失败/提示文案里回声节标题的统一限长（2026-10-09 台账 P1-11）：node.title 是标题行原文、
 * 长度只受文件上限约束，6000 码位标题进 miss/notice 文本就是 18 KB 一条。截断带同族可见标记。
 * 2026-11-22 起带上目录行印的显示序号——失败响应里给出的候选必须与目录上印的逐字一致，
 * 抄回来才定位得到（`Tool: read (2)`）；第 1 个与普通节不带后缀。
 */
export const echoTitle = (text: string): string => truncateHeading(text, CONFIG.sectionMetaTitleChars);

const nodeDisplayTitle = (node: IndexedNode): string =>
  echoTitle(nodeHeading(node)) + ordinalSuffix(node.meta.titleOrdinal ?? 1);

const headingLabel = (node: IndexedNode): string => `"${nodeDisplayTitle(node)}" at line ${node.lineRange[0]}`;

/**
 * 可抄坐标串（裁定 32 §6.2）：只印 `section_line`（= 入参名，照抄即成功）。
 * 结束行不再印成`upto=`——该入参已删，照抄会吃 zod strict -32602；它仍在目录行尾注 {起-止} 里可读。
 */
const copyableRanges = (nodes: IndexedNode[], limit: number): string =>
  [...nodes]
    .sort((a, b) => a.lineRange[0] - b.lineRange[0])
    .slice(0, limit)
    .map((n) => `section_line=${n.lineRange[0]}`)
    .join(" or ");

/**
 * 尾注内芯的印刷格式（裁定 27）：`起-止 子节数 规模` 三段，规模直印 UTF-8 字节数（2026-10-09 起 k 缩写形废止）。
 * 判定对象是我们自己印在目录行尾的提示（非 Markdown 结构），不在 §2.3 红线内；正则里也没有门禁盯的结构片段。
 */
const PRINTED_NOTE_INNER = /^\d+-\d+ \d+ \d+$/;

/**
 * 剥掉目录行尾我们自印的两段提示（裁定 27 第四级的剥子）：` {起-止 子节数 规模}` 尾注与可选的 ` [tags]`。
 * 剥法以印刷源头为准——outlineRender.outlineLine 按"标题 → 尾注 → tags"拼装，这里倒过来从字符串末尾
 * 先剥 tags 再剥尾注；尾注内芯必须严格符合印刷格式（全数字三段），tags 段内不得再有方括号，对不上就一个
 * 字符都不动：真标题自带的 `{experimental}` 这类结尾不是我们的产品，剥了就是改写调用方的输入。
 * 返回 null = 没带我们印的尾巴（或剥完只剩空白），调用方据此跳过重对。
 */
function stripPrintedTail(raw: string): string | null {
  let t = raw.trim();
  let stripped = false;
  if (t.endsWith("]")) {
    const open = t.lastIndexOf("[");
    // tags 段印作 ` [词, 词]`（词表出自 tokenizer，不含方括号）；段内再出现 `]` 就不是我们的产品
    if (open > 0 && t[open - 1] === " " && !t.slice(open + 1, -1).includes("]")) {
      t = t.slice(0, open - 1);
      stripped = true;
    }
  }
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

/** 标题比对：三级判定（整行照抄 → 只要标题文字 → 前缀），加上"只当候选"的反向一级 */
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

/** 反向命中（抄回来的比目录上印的还长）只当候选，不直接读：它更可能是另一节的近似名，读了就是静默给错 */
function headingCandidates(nodes: IndexedNode[], want: { text: string; stripped: string }): IndexedNode[] {
  const limit = CONFIG.headingCandidateMax;
  const reverse = nodes.filter((n) => {
    const have = nodeForms(n);
    return want.text.startsWith(have.text) || want.stripped.startsWith(have.stripped);
  });
  const pool = reverse.length > 0 ? reverse : nodes.filter((n) => nodeHeading(n).includes(want.stripped));
  return pool.slice(0, limit);
}

/** 多解时用行号就近消歧，**要求严格更近**；消不了返回原清单（调用方据此回候选） */
function disambiguate(picked: IndexedNode[], line: number | undefined): IndexedNode[] {
  if (picked.length < 2 || line === undefined) return picked;
  const byDistance = [...picked].sort((a, b) => Math.abs(a.lineRange[0] - line) - Math.abs(b.lineRange[0] - line));
  const nearest = byDistance[0];
  const runnerUp = byDistance[1];
  return Math.abs(nearest.lineRange[0] - line) < Math.abs(runnerUp.lineRange[0] - line) ? [nearest] : picked;
}

/**
 * 按自印序号消歧（2026-11-22 DESIGN 高重复标题文档适配 §三）：`Tool: read (2)` 只留**第 2 次出现**的那节。
 * 序号来自索引期的 `titleOrdinal`（与目录行印刷同一真源），所以"目录上印的"与"匹配时认的"不可能分叉。
 * 命中的节点里没有该次序时返回空数组——那是真查无，不退回"按标题给一堆候选"（调用方会走到 miss）。
 */
function byOrdinal(picked: IndexedNode[], ordinal: number): IndexedNode[] {
  return picked.filter((n) => (n.meta.titleOrdinal ?? 1) === ordinal);
}

const byLineAsc = (nodes: IndexedNode[]): IndexedNode[] => [...nodes].sort((a, b) => a.lineRange[0] - b.lineRange[0]);

/**
 * 尾注坐标那节的标题是否与整行标题**在剥掉自印序号后逐字相等**（2026-11-22 审查返修）。
 *
 * 这里刻意比 `matchByHeading` 严：那一级含"前缀相等"，而 `步骤 (2)` 正是 `步骤` 的前缀延展，
 * 用前缀判会让"重复组第 2 个的整行"（标题 `步骤`、尾注指向它自己）被真标题 `步骤 (2)` 抢走。
 * 逐字相等则两个方向各归各位：真标题节标题就是 `步骤 (2)`、重复组那节标题是 `步骤`。
 */
function printedTitleAgrees(node: IndexedNode, tail: string): boolean {
  const have = nodeForms(node);
  const { text: bare } = stripPrintedOrdinal(tail.trim());
  const want = headingForms(bare);
  return [have.text, have.stripped].some((h) => h === want.text || h === want.stripped);
}

/**
 * 剥自印层后重对（裁定 27 第四级 + 2026-11-22 序号）。
 *
 * 两条候选来源，按"证据强度"排序：
 * ① **整行自带的尾注 `{起-止}`**（`printedTailStartLine`）：行号是源文件真实印出的坐标，
 *    整行照抄时它最权威——只要有一节的起始行等于它，就是它（裁定 24「尾注里的行号是定位凭据」）。
 *    这一条同时解掉两个方向相反的病：
 *    - 真标题字面以 ` (n)` 结尾（`## 步骤 (2)`）：它的整行尾注指向它自己，不会被"剥序号"误剥到重复组第 n 节；
 *    - 重复组第 n 个（目录上印 `步骤 (2)`）：它的整行尾注指向它自己，不会被 plain 形态误判成真标题那节。
 * ② 逐层剥自印格式（尾注 / tags / 显示序号 / 截断标记）后按标题重对，**带序号的形态优先**
 *    （抄回来的 `Tool: read (2)` 最具体的解释就是"第 2 次出现"；退化成不带序号只会退回一堆候选）。
 * 每层都先按出现次序（若带 `(n)`）筛，再按行号就近——消不掉就返回多解清单（不猜）。
 */
function matchPeeled(
  nodes: IndexedNode[],
  raw: string,
  line: number | undefined,
): { picked: IndexedNode[]; effective: { text: string; stripped: string } } | null {
  // ① 整行尾注坐标优先（整行照抄时最权威的凭据）
  const tailStart = printedTailStartLine(raw);
  if (tailStart !== undefined) {
    const atTail = nodes.filter((n) => n.lineRange[0] === tailStart);
    const tail = stripPrintedTail(raw);
    if (atTail.length === 1 && tail !== null && printedTitleAgrees(atTail[0], tail)) {
      return { picked: atTail, effective: headingForms(tail) };
    }
  }
  // ② 逐层剥自印格式后按标题重对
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

/**
 * 按标题定位（裁定 24 的主路径；裁定 27 加第四级——三级全落空后剥自印尾注再完整跑一遍；
 * 2026-11-22 加同名节显示序号：` (n)` 属自印格式，剥尾时一并剥掉，再按剥后原题 + 出现次序消歧）。
 */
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
    // 先原样对、全落空才剥了重对——真标题恰好撞尾注格式（如 `配置 {5-20 2 332}`）时
    // 原样优先命中它自己，不会被误剥。剥尾只剥我们自印的格式（尾注 / tags / 显示序号 / 截断标记），
    // 普通超长文字不受影响（"只进候选"底线不动）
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
    // 候选按行号升序：`p.index` 是自底向上装配的，不排会输出"第 5 行、第 1 行"这种倒挂清单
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
  // 节与节之间没有缝，落空只可能是首标题前的空白、超出全文，或降级文档的段组缝隙。
  // 三种都报"最近一节的完整区间"才叫可抄——只报起始行会指向一个并不存在的入口
  const near = nearestNode(nodes, line);
  return {
    miss: near
      ? `Line ${line} is outside every section range in ${displayPath(p.absPath)} (${p.lineStarts.length} lines total). The nearest section is "${echoTitle(nodeHeading(near))}"; copy section_line=${near.lineRange[0]} (its range is lines ${near.lineRange[0]}-${near.lineRange[1]}), or fetch the outline again`
      : `No content can be located at line ${line}: ${displayPath(p.absPath)} has no locatable sections (${p.lineStarts.length} lines total); fetch the outline again`,
  };
}

/**
 * 定位一节（裁定 24）。标题优先、行号当校验：文件改动后标题比行号稳，而漂移恰恰是要报的东西。
 * 三态里的"坐标对不上"不拒读——把新坐标写进 notices，要不要重取整份大纲由调用方判断。
 *
 * 2026-10-06 裁定 32 §7改判裁定 30 的三分叉：**戳不符不再软照读**，由调用方在上游拦掉并回失败响应包装。
 * 真实戳一致才走到这里，才有资格说"文件版本没变"。2026-11-13 的 unverified 哨兵也走到这里，但那是跳过比对，
 * 不是戳一致，不得再说那句话。
 */
export function mismatchedCoordinate(args: SectionArgs, start: number, end: number): string | undefined {
  const line = args.section_line;
  if (line !== undefined && (line < start || line > end)) return `line ${line}`;
  if (args.heading !== undefined && line !== undefined && line !== start) return `line ${line}`;
  return undefined;
}

export function coordinateDriftNotice(node: IndexedNode, wrong: string, versionSkipped: boolean): string {
  // 戳与当前一致才有资格说"文件版本没变"（裁定 32 §7.2）。哨兵路径没有比对，只报当前范围。
  const versionClause = versionSkipped
    ? "doc_version was not compared"
    : "the file version is unchanged because doc_version matches the current version";
  const [start, end] = node.lineRange;
  return `The supplied coordinate (${wrong}) does not match this section's current coordinates (${versionClause}): "${echoTitle(nodeHeading(node))}" now spans lines ${start}-${end}; content was read anyway`;
}
