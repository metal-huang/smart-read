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

function segmentSingleRunIcu(seg: Intl.Segmenter, run: string): string[] {
  const out: string[] = [];
  for (const item of seg.segment(run)) {
    if (item.isWordLike) out.push(item.segment);
  }
  return out;
}

/** 批量切分多个 CJK run（以换行分隔单次提交给 Intl.Segmenter，避免数万次原生 BreakIterator 克隆撑高进程 RSS） */
function segmentCjkRunsIcu(runs: readonly string[]): string[][] {
  if (runs.length === 0) return [];
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  if (runs.length === 1) return [segmentSingleRunIcu(segmenter, runs[0])];
  const joined = runs.join("\n");
  const buckets: string[][] = Array.from({ length: runs.length }, () => []);
  let idx = 0;
  let runEnd = runs[0].length;
  for (const seg of segmenter.segment(joined)) {
    if (!seg.isWordLike) continue;
    while (seg.index >= runEnd && idx + 1 < runs.length) {
      idx++;
      runEnd += 1 + runs[idx].length;
    }
    buckets[idx].push(seg.segment);
  }
  return buckets;
}
let segmenter: Intl.Segmenter | undefined;

function tokenizeWithBatch(text: string, segmentBatch: (runs: readonly string[]) => string[][]): string[] {
  const slots: Array<string | null> = [];
  const cjkRuns: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    if (CJK_RUN.test(run)) {
      slots.push(null);
      cjkRuns.push(run);
    } else {
      slots.push(run);
    }
  }
  if (cjkRuns.length === 0) return slots as string[];
  const buckets = segmentBatch(cjkRuns);
  const out: string[] = [];
  let idx = 0;
  for (const slot of slots) {
    if (slot !== null) out.push(slot);
    else out.push(...buckets[idx++]);
  }
  return out;
}

/** 英文/数字走 TOKEN_RE，CJK run 交由策略切分（支持可选批量切分器以收敛原生迭代器克隆次数） */
export function makeWords(
  segmentCjk: (run: string) => string[],
  segmentCjkBatch?: (runs: readonly string[]) => string[][],
): (text: string) => string[] {
  return (text) => {
    if (segmentCjkBatch) return tokenizeWithBatch(text, segmentCjkBatch);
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
  return {
    name: "icu",
    words: makeWords((run) => segmentCjkRunsIcu([run])[0], segmentCjkRunsIcu),
  };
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
