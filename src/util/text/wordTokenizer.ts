/**
 * 词级切词策略核心：为大纲 tags 与切点词边界提供词形切分。
 * 英文/数字复用 TOKEN_RE（与检索侧保持一致）；CJK run 交给可插拔策略，内置 `icu` 基于 Node Intl.Segmenter（零依赖）。
 */
import { CJK_RUN, TOKEN_RE } from "./tokenizer.js";

/** 配置文件中 tagTokenizer 的合法取值 */
export type TagTokenizerChoice = "icu" | "jieba" | "auto";

/** 词级切词策略。`words` 输入任意文本、输出词元流（英文小写、CJK 整词；单字 CJK 词元原样保留，由下游长度过滤剔除） */
export interface WordTokenizer {
  /** 策略名（icu / jieba），用于标识实际生效的策略 */
  readonly name: "icu" | "jieba";
  words(text: string): string[];
}

/** CJK run → 词元流（单字词元保留，由下游长度过滤处置） */
function segmentCjkIcu(run: string): string[] {
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const out: string[] = [];
  for (const seg of segmenter.segment(run)) {
    if (seg.isWordLike) out.push(seg.segment);
  }
  return out;
}
let segmenter: Intl.Segmenter | undefined;

/** 英文/数字走 TOKEN_RE，CJK run 交由策略切分 */
export function makeWords(segmentCjk: (run: string) => string[]): (text: string) => string[] {
  return (text) => {
    const out: string[] = [];
    for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
      const run = match[0];
      if (CJK_RUN.test(run)) out.push(...segmentCjk(run));
      else out.push(run);
    }
    return out;
  };
}

export function createIcuTokenizer(): WordTokenizer {
  return { name: "icu", words: makeWords(segmentCjkIcu) };
}

/**
 * 词边界集合（UTF-16 码元下标，每个词元的起点）：供取窗吸附与 clue 截断按词边界切分，避免切半中文词。
 */
export function wordStarts(t: WordTokenizer, text: string): Set<number> {
  const starts = new Set<number>();
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    const base = match.index ?? 0;
    if (!CJK_RUN.test(run)) {
      starts.add(base);
      continue;
    }
    let cursor = 0;
    for (const w of t.words(run)) {
      const i = run.indexOf(w, cursor);
      if (i < 0) break;
      starts.add(base + i);
      cursor = i + w.length;
    }
  }
  return starts;
}
