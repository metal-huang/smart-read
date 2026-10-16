/**
 * StructureScorer（设计 §5.4A）：结构质量评分器，零依赖特征打分。
 * 把二值 mode 降级泛化为连续分 [0,1] + 三档策略提示；纯读取时派生数据。
 * 四指标：标题密度 / 平均段落长度 / 相邻段落 bigram 衔接率 / top 高频词段间分布熵。
 */
import { CONFIG } from "../config.js";
import { tokenize, bigramSet, jaccard } from "../search/tokenizer.js";
import { sliceLines, buildLineStarts } from "./sectionIndexer.js";
import type { ParseResult, HeadingDraft } from "./structureParser.js";
import type { StructureScore } from "../types.js";

export type { StructureScore };

/**
 * 归一化参数（指标 → [0,1] 分量的线性映射端点）。
 * E1 2026-10-08 换字节口径：端点 = 旧 token 端点 × r，r = 字节/折算token ≈ 2.16
 * （tests/fixtures 两个语料实测 2.172 / 2.159——中文为主混 ASCII 结构标记的混合比率；
 * 纯中文是 2.0、纯 ASCII 是 3.0，固定端点只能取一处，按锚定语料的分档行为不变来标定）。
 * 初版曾按最坏情形 ×2 标定，混合语料上 score 掉出 0.6 分档（实测 0.54），故改按 r 重标。
 */
const HEADING_DENSITY_CAP = 7.4; // ≥7.4 标题/2KB 视为满分（= 旧「8 标题/千 token」× r≈2.16 的字节等值）
const PARAGRAPH_IDEAL_BYTES = 430; // ≤ 此值段落长度分量满分（旧 200 token × r）
const PARAGRAPH_BAD_BYTES = 1720; // ≥ 此值段落长度分量 0 分（旧 800 token × r）
const COHESION_CAP = 0.12; // bigram Jaccard ≥ 此值衔接分量满分
const TOP_TERM_COUNT = 10;
/** 高频词预过滤：出现在 >50% 段落中的词视同功能词，不参与离散度计算 */
const STOPWORD_DF_RATIO = 0.5;

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

function flattenHeadings(nodes: HeadingDraft[]): HeadingDraft[] {
  const out: HeadingDraft[] = [];
  const walk = (list: HeadingDraft[]): void => {
    for (const h of list) {
      out.push(h);
      walk(h.children);
    }
  };
  walk(nodes);
  return out;
}

function strategyHint(score: number): string {
  const [low, high] = CONFIG.strategyHintThresholds;
  if (score >= high) return "Well-structured; prefer progressive smart_read_section drill-down";
  if (score >= low) return "Moderately structured; combine section drill-down with smart_read_search";
  return "Sparse structure; prefer smart_read_search and paragraph chunks over progressive drill-down";
}

/** top 高频词的段间分布熵（归一至 [0,1]）：熵高 = 词均匀散落各段 = 主题离散 */
function termDispersion(paragraphTexts: string[]): number {
  const n = paragraphTexts.length;
  if (n < 2) return 0;
  const paraTokens = paragraphTexts.map(tokenize);
  const paraSets = paraTokens.map((t) => new Set(t));

  // 全文词频 + 文档频率预过滤（功能词剔除）
  const freq = new Map<string, number>();
  const df = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const t of paraTokens[i]) {
      freq.set(t, (freq.get(t) ?? 0) + 1);
    }
    for (const t of paraSets[i]) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }
  const candidates = [...freq.entries()]
    .filter(([t]) => (df.get(t) ?? 0) / n <= STOPWORD_DF_RATIO)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_TERM_COUNT);
  if (candidates.length === 0) return 0;

  const logN = Math.log(n);
  let total = 0;
  for (const [term] of candidates) {
    // 该词在各段的出现次数分布 → 香农熵 → /ln(n) 归一
    let sum = 0;
    const probs: number[] = [];
    for (let i = 0; i < n; i++) {
      let c = 0;
      for (const t of paraTokens[i]) if (t === term) c++;
      probs.push(c);
      sum += c;
    }
    if (sum === 0) continue;
    let h = 0;
    for (const p of probs) {
      if (p > 0) h -= (p / sum) * Math.log(p / sum);
    }
    total += h / logN;
  }
  return total / candidates.length;
}

/**
 * @param totalBytes 全文 UTF-8 字节数，由调用方算好传入——评分器不再自行计量，
 *   否则同一次请求内同一份全文被计数两遍（PRD 第六部分反模式 10）。
 */
export function scoreStructure(parse: ParseResult, totalBytes: number): StructureScore {
  // 空文档无可读内容：全部分量 0，直接最低档（避免"无段落=满分中性"的虚高）
  if (parse.sourceText.trim().length === 0) {
    return {
      score: 0,
      metrics: { heading_density: 0, avg_paragraph_bytes: 0, lexical_cohesion: 0, top_term_dispersion: 0 },
      strategy_hint: strategyHint(0),
    };
  }
  const lineStarts = buildLineStarts(parse.sourceText);
  const paragraphTexts = parse.paragraphs.map((p) => sliceLines(parse.sourceText, lineStarts, p.startLine, p.endLine));
  const headings = flattenHeadings(parse.headings);

  // 指标 1：标题密度（无标题 = 0 分量）。每 2KB 字节的标题数（旧「每千 token」的字节等值标定）
  const headingDensity = totalBytes > 0 ? headings.length / (totalBytes / 2000) : 0;

  // 指标 2：平均段落长度
  const avgParagraphBytes = parse.paragraphs.length > 0 && totalBytes > 0 ? totalBytes / parse.paragraphs.length : 0;

  // 指标 3：相邻段落 bigram 衔接率均值（<2 段无法计算，视为满分中性）
  let cohesion = 1;
  if (paragraphTexts.length >= 2) {
    const sets = paragraphTexts.map(bigramSet);
    let sum = 0;
    for (let i = 0; i < sets.length - 1; i++) sum += jaccard(sets[i], sets[i + 1]);
    cohesion = sum / (sets.length - 1);
  }

  // 指标 4：top 高频词段间分布熵（<2 段无法计算，视为 0）
  const dispersion = termDispersion(paragraphTexts);

  // 归一化分量
  const cHeading = clamp01(headingDensity / HEADING_DENSITY_CAP);
  const cParagraph =
    parse.paragraphs.length === 0
      ? 1
      : clamp01(1 - (avgParagraphBytes - PARAGRAPH_IDEAL_BYTES) / (PARAGRAPH_BAD_BYTES - PARAGRAPH_IDEAL_BYTES));
  const cCohesion = clamp01(cohesion / COHESION_CAP);
  // 段落 <4 时离散度样本不足（top 词多为单段词 → 熵趋 0 → 虚假满分），取中性 0.5
  const cDispersion = paragraphTexts.length < 4 ? 0.5 : clamp01(1 - dispersion);

  const w = CONFIG.scoreWeights;
  const score =
    w.headingDensity * cHeading + w.paragraphLen * cParagraph + w.cohesion * cCohesion + w.dispersion * cDispersion;

  return {
    score: Math.round(score * 100) / 100,
    metrics: {
      heading_density: Math.round(headingDensity * 100) / 100,
      avg_paragraph_bytes: Math.round(avgParagraphBytes),
      lexical_cohesion: Math.round(cohesion * 1000) / 1000,
      top_term_dispersion: Math.round(dispersion * 1000) / 1000,
    },
    strategy_hint: strategyHint(score),
  };
}
