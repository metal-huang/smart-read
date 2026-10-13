/**
 * 命中行取窗不变量模糊探针（开发侧共享件：tests smoke 档 + bench 全量档，AGENTS §2.8 tools/）。
 * 来源：2026-10-14 对抗审查第三轮——一次性 4000 例探针实逮 P1 双根因（链式越组丢账 +
 * 吸附后重叠片段交叉，主仓 c1d2fc8 修复），按用户裁定沉淀为常驻资产，不再用完即删。
 *
 * 构造：LCG 伪随机（seed 固定可复现）生成多组长行——20 码位唯一命中词（≥15 避免短路
 * 与子串误伤）、组间 gap 21~100 码位（>FOCUS_GAP=20 保证分组，混「。」句子档候选/
 * 「，」子句档候选/拉丁串词完整性触发）、首尾拉丁填充串；偶数 case 挂 ICU wordStarts。
 *
 * 五条不变量（对行为契约断言、不钉实现细节，实现重写不需改探针）：
 * - A：命中行 payload ≤330 码位（lineChars 200 + 2×EXPAND_SLACK 64，v2.1 软上限铁律）；
 * - B：每个命中词至多完整展示一次（片段重叠重复渲染即违）；
 * - C：`[+N matches]` 的 ΣN == 不可见命中数（记账守卫，虚报信息缺口即违）；
 * - D：无半词孤儿——省略接缝两侧切口不落拉丁词内部（切口恰为命中词边界豁免：词完整性
 *     内缩子情形 B 的钳位合法落点，纯文本检查不可分辨，见 IMPL 第三轮验证节）；
 * - E：展示片段为原文单调连续切片（越界/乱序/拼接即违）。
 */
import { cpLength } from "../src/search/text.js";
import { buildSearchIndex, type SearchHit } from "../src/search/searchIndex.js";
import { formatHits, type HitFormatOptions } from "../src/search/hitFormat.js";
import { parseStructure } from "../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../src/pipeline/sectionIndexer.js";
import { createIcuTokenizer, wordStarts } from "../src/search/wordTokenizer.js";

export interface ProbeViolation {
  caseIdx: number;
  invariant: "A" | "B" | "C" | "D" | "E";
  detail: string;
  /** 最小复现构造：line/terms 可直接贴回钉死用例 */
  line: string;
  terms: string[];
  payload: string;
}

export interface ProbeResult {
  cases: number;
  violations: ProbeViolation[];
}

/** 软上限：lineChars(200) + 2×EXPAND_SLACK(64)，与 hitWindow 口径一致 */
const SOFT_CAP = 330;
const WORD_CHAR = /[a-zA-Z0-9_]/;

/** 线性同余伪随机（Numerical Recipes 常数），seed 固定 ⇒ 用例序列可复现 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** 组间 gap：21~100 码位，混「。」（句子档）/「，」（子句档）/拉丁串（词完整性触发） */
function gap(rnd: () => number): string {
  const len = 21 + Math.floor(rnd() * 80);
  const kind = Math.floor(rnd() * 3);
  return kind === 0 ? "。".repeat(len) : kind === 1 ? "，".repeat(len) : "x".repeat(len);
}

/** 单例构造：2~8 组命中词 + 首尾拉丁填充（保证行长超 lineChars 走聚焦路径） */
function buildCase(rnd: () => number, caseIdx: number): { line: string; terms: string[] } {
  const n = 2 + Math.floor(rnd() * 7);
  const terms = Array.from({ length: n }, (_, i) => `tok${String(caseIdx).padStart(4, "0")}_${i}_${"z".repeat(10)}`);
  const parts = ["q".repeat(80 + Math.floor(rnd() * 300)), terms[0]];
  for (let i = 1; i < n; i++) parts.push(gap(rnd), terms[i]);
  parts.push("s".repeat(80 + Math.floor(rnd() * 200)));
  return { line: parts.join(""), terms };
}

interface Seam {
  /** 码位标记里的 N；-1 = 裸 …（边缘切，无计数） */
  n: number;
  start: number;
  end: number;
}

/** 解析 payload：…[+N matches]… 为整段计数接缝，裸 … 为边缘切 */
function parseSeams(payload: string): Seam[] {
  const seams: Seam[] = [];
  for (let i = 0; i < payload.length;) {
    if (payload[i] === "…") {
      const m = /^\[\+(\d+) matches\]…/.exec(payload.slice(i + 1));
      if (m) {
        const width = 1 + m[0].length;
        seams.push({ start: i, end: i + width, n: Number(m[1]) });
        i += width;
      } else {
        seams.push({ start: i, end: i + 1, n: -1 });
        i += 1;
      }
    } else i++;
  }
  return seams;
}

/** A：命中行 payload ≤ 软上限（码位） */
function checkA(payload: string): string | null {
  const cp = cpLength(payload);
  return cp > SOFT_CAP ? `payload ${cp} 码位 > ${SOFT_CAP}` : null;
}

/** B：每个命中词至多完整展示一次（片段重叠重复渲染即违） */
function checkB(segs: string[], terms: string[]): string[] {
  const details: string[] = [];
  for (const t of terms) {
    const cnt = segs.reduce((n, s) => n + (s.split(t).length - 1), 0);
    if (cnt > 1) details.push(`${t} 完整展示 ${cnt} 次（重复渲染）`);
  }
  return details;
}

/** C：`[+N matches]` 的 ΣN == 不可见命中数（出现过即可见） */
function checkC(seams: Seam[], segs: string[], terms: string[]): string | null {
  const sumDrops = seams.reduce((a, s) => a + Math.max(0, s.n), 0);
  const invisible = terms.filter((t) => !segs.some((s) => s.includes(t))).length;
  return sumDrops === invisible ? null : `ΣN=${sumDrops} ≠ 不可见命中数 ${invisible}`;
}

/** E：片段为原文单调连续切片；返回各片段在行上的区间（供 D 用），失败时 eFail 非空 */
function spanSegs(line: string, segs: string[]): { spans: Array<[number, number]>; eFail: string | null } {
  const spans: Array<[number, number]> = [];
  let cursor = 0;
  for (const seg of segs) {
    if (seg.length === 0) {
      spans.push([cursor, cursor]);
      continue;
    }
    const at = line.indexOf(seg, cursor);
    if (at < 0) return { spans, eFail: `片段 ${JSON.stringify(seg.slice(0, 30))}… 非原文单调切片` };
    spans.push([at, at + seg.length]);
    cursor = at + seg.length;
  }
  return { spans, eFail: null };
}

/** D：无半词孤儿——接缝两侧切口不落拉丁词内部（切口恰为命中词边界豁免：子情形 B 钳位合法落点） */
function checkD(line: string, terms: string[], seams: Seam[], spans: Array<[number, number]>): string[] {
  const bounds = new Set<number>();
  for (const t of terms) {
    for (let at = line.indexOf(t); at >= 0; at = line.indexOf(t, at + 1)) {
      bounds.add(at);
      bounds.add(at + t.length);
    }
  }
  const isWord = (ch: string | undefined): boolean => ch !== undefined && WORD_CHAR.test(ch);
  // 左切口 p：展示片段止于 p，line[p-1]/line[p] 同为词字符 ⇒ 词被切半
  const halfAtLeft = (p: number): boolean =>
    p > 0 && p < line.length && isWord(line[p - 1]) && isWord(line[p]) && !bounds.has(p);
  // 右切口 q：展示片段起于 q，line[q-1]/line[q] 同为词字符 ⇒ 词被切半
  const halfAtRight = (q: number): boolean =>
    q > 0 && q < line.length && isWord(line[q - 1]) && isWord(line[q]) && !bounds.has(q);
  const details: string[] = [];
  for (let j = 0; j < seams.length; j++) {
    const p = spans[j]?.[1];
    const q = spans[j + 1]?.[0];
    if (p !== undefined && halfAtLeft(p)) details.push(`左切口 ${p} 落词内部（半词孤儿）`);
    if (q !== undefined && halfAtRight(q)) details.push(`右切口 ${q} 落词内部（半词孤儿）`);
  }
  return details;
}

function checkInvariants(caseIdx: number, line: string, terms: string[], payload: string): ProbeViolation[] {
  const out: ProbeViolation[] = [];
  const v = (invariant: ProbeViolation["invariant"], detail: string): ProbeViolation => ({
    caseIdx,
    invariant,
    detail,
    line,
    terms,
    payload,
  });
  const a = checkA(payload);
  if (a) out.push(v("A", a));
  const seams = parseSeams(payload);
  const segs: string[] = [];
  let prev = 0;
  for (const s of seams) {
    segs.push(payload.slice(prev, s.start));
    prev = s.end;
  }
  segs.push(payload.slice(prev));
  for (const d of checkB(segs, terms)) out.push(v("B", d));
  const c = checkC(seams, segs, terms);
  if (c) out.push(v("C", c));
  const { spans, eFail } = spanSegs(line, segs);
  if (eFail) out.push(v("E", eFail));
  else for (const d of checkD(line, terms, seams, spans)) out.push(v("D", d));
  return out;
}

/**
 * 跑探针：count 例，全部走真实管线（parseStructure → buildSearchIndex → formatHits）。
 * 返回违规清单（空 = 五不变量全过）；违规自带最小复现构造。
 */
export function runProbe(seed: number, count: number): ProbeResult {
  const rnd = lcg(seed);
  const icu = createIcuTokenizer();
  const violations: ProbeViolation[] = [];
  for (let i = 0; i < count; i++) {
    const { line, terms } = buildCase(rnd, i);
    const doc = `# A\n${line}`;
    const li = buildSearchIndex(indexSections(parseStructure(doc)).roots, doc, buildLineStarts(doc));
    const hits: SearchHit[] = [{ line: 2, docId: li.lineOwner.get(2)!, score: 1, method: "exact" }];
    const opts: HitFormatOptions = {
      maxHits: 100,
      maxBytes: 40_960,
      context: 0,
      lineChars: 200,
      terms,
    };
    if (i % 2 === 0) opts.wordStarts = (t: string) => wordStarts(icu, t);
    const row = formatHits(hits, li, opts).text.split("\n")[1];
    const payload = row.slice(row.indexOf(": ") + 2);
    violations.push(...checkInvariants(i, line, terms, payload));
  }
  return { cases: count, violations };
}
