/**
 * 词级切词策略核心（DESIGN 20261009 tags切词策略可插拔，裁定 T2/T3/T4）：大纲 tags 的候选词来源。
 *
 * 与 search 的 bigram 切分（search/tokenizer.ts）分工：bigram 服务检索（对称子串匹配，不对外展示），
 * 这里服务 tags——tags 以词形印给读者，碎片与假词直接误导。只在建索引时多跑一遍，随解析产物进缓存。
 *
 * 本文件是跨层共享的纯切词底座（search 与 pipeline 都向下依赖它），故下沉到 util/text。
 * jieba 的运行时探测与策略解析（依赖 import 探测 / createRequire）留在 search/wordTokenizer.ts，
 * 只引用本文件导出的切词核心。英文词元行为与 search 的 tokenize 完全一致（同一正则）；
 * 只有 CJK run 交给策略。内置 `icu`：Intl.Segmenter（Node ≥20 全量 ICU，零依赖零数据文件，
 * 不触「禁止 NLP 分词依赖」裁定）。
 */
import { CJK_RUN, TOKEN_RE } from "./tokenizer.js";

/** 配置文件里 tagTokenizer 的合法取值（DESIGN 20261009 裁定 T3） */
export type TagTokenizerChoice = "icu" | "jieba" | "auto";

/** 词级切词策略。`words` 输入任意文本、输出词元流（英文小写、CJK 整词；单字 CJK 词元原样保留，由下游长度过滤剔除） */
export interface WordTokenizer {
  /** 策略名（icu / jieba），回退发生时用于确定实际生效的策略 */
  readonly name: "icu" | "jieba";
  words(text: string): string[];
}

/** CJK run → 词元流。icu 的词元可能带单字（词典未收录的词拆字），过滤留给 tags 的长度闸 */
function segmentCjkIcu(run: string): string[] {
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const out: string[] = [];
  for (const seg of segmenter.segment(run)) {
    if (seg.isWordLike) out.push(seg.segment);
  }
  return out;
}
let segmenter: Intl.Segmenter | undefined;

/** 英文/数字照 tokenize 的正则走，CJK run 交策略——英文词元行为因此与既有 tokenize 逐字一致 */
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
 * 词边界集合（UTF-16 码元下标，每个词元的起点）：搜索命中行多片段取窗的省略切点只落词边界
 * （2026-10-10 用户裁定：切点用可插拔分词器定界，不按字硬切——中文两字词不许切半）。
 * 沿 makeWords 的同款迭代定位词元起点；策略词元定位失败（理论不可达）时跳过该词元。
 * CJK/拉丁接缝 TOKEN_RE 恒切开（「安装node」有 {0,2} 两个词起点）；真正内部无边界的是
 * 纯 `[a-z0-9_]` 长 run（如长标识符），切点落在 run 边缘。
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
