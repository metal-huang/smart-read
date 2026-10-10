/**
 * 词级切词策略（DESIGN 20261009 tags切词策略可插拔，裁定 T2/T3/T4）：大纲 tags 的候选词来源。
 *
 * 与 search 的 bigram 切分（tokenizer.ts）分工：bigram 服务检索（对称子串匹配，不对外展示），
 * 这里服务 tags——tags 以词形印给读者，碎片与假词直接误导。只在建索引时多跑一遍，随解析产物进缓存。
 *
 * 英文词元行为与 tokenizer.tokenize 完全一致（同一正则）；只有 CJK run 交给策略。
 * 内置 `icu`：Intl.Segmenter（Node ≥20 全量 ICU，零依赖零数据文件，不触「禁止 NLP 分词依赖」裁定）。
 * 可选 `jieba`：探测 @node-rs/jieba，不进依赖清单（裁定 T4），装了才用、没装回退 icu。
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { CJK_RUN, TOKEN_RE } from "./tokenizer.js";
import type { TagTokenizerChoice } from "../accessPolicy.js";

/** 词级切词策略。`words` 输入任意文本、输出词元流（英文小写、CJK 整词；单字 CJK 词元原样保留，由下游长度过滤剔除） */
export interface WordTokenizer {
  /** 策略名（icu / jieba），回退发生时用于确定实际生效的策略 */
  readonly name: "icu" | "jieba";
  words(text: string): string[];
}

/** jieba 适配缝：只依赖 cut 一个入口，测试用假探针打桩，不真装包也能测派发与回退 */
export interface JiebaProbe {
  cut(text: string): string[];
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
function makeWords(segmentCjk: (run: string) => string[]): (text: string) => string[] {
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

/** jieba 可能吐出标点/空白/拉丁碎片（词颗粒度不纯），只留整段 CJK run 内的词 */
export function createJiebaTokenizer(probe: JiebaProbe): WordTokenizer {
  return { name: "jieba", words: makeWords((run) => probe.cut(run).filter((w) => w.length > 0 && CJK_RUN.test(w))) };
}

/** jieba v2 的最小结构面（真类型走 import 的静态声明；require 面只认这几个成员） */
interface JiebaLike {
  withDict(dict: Uint8Array): { cut(text: string): string[] };
}
interface JiebaModuleLike {
  Jieba?: JiebaLike;
  default?: { Jieba?: JiebaLike };
}
interface JiebaDictModuleLike {
  dict?: Uint8Array;
  default?: { dict?: Uint8Array };
}

/**
 * jieba v2 是类 API：`Jieba.withDict(dict)` 带词典实例化后 `instance.cut(text)`。
 * dict 模块把词典文本读成 Uint8Array 随包分发，此处同步初始化一次（只在配置选了 jieba/auto 时才会走到）。
 * CJS interop 的 default 形态一并认（两代导出形态都要兜住）。
 */
function buildJiebaProbe(jiebaMod: JiebaModuleLike, dictMod: JiebaDictModuleLike): JiebaProbe | null {
  const Ctor = jiebaMod.Jieba ?? jiebaMod.default?.Jieba;
  const dict = dictMod.dict ?? dictMod.default?.dict;
  if (!Ctor || typeof Ctor.withDict !== "function" || !dict) return null;
  const instance = Ctor.withDict(dict);
  return { cut: (text: string) => instance.cut(text) };
}

/**
 * jieba 探测（裁定 T4 解析顺序）：先 `import("@node-rs/jieba")`（覆盖同仓 node_modules），
 * 失败再 createRequire(用户 cwd) 按字面量说明符 require（覆盖用户在自己的项目目录装包、
 * server 以该项目为 cwd 启动）。两处都取不到即视为未安装，返回 null——
 * 绝不抛异常，探测失败是预期分支不是错误。import/require 目标全是字面量（红线可核对）。
 */
export async function loadJieba(): Promise<JiebaProbe | null> {
  try {
    const [mod, dictMod] = await Promise.all([import("@node-rs/jieba"), import("@node-rs/jieba/dict.js")]);
    const probe = buildJiebaProbe(mod, dictMod);
    if (probe) return probe;
  } catch {
    /* 落到 cwd 解析 */
  }
  try {
    // NodeRequire 的调用签名返回 any：收窄成 unknown 再按结构面断言，红线 lint 可核对
    const req = createRequire(join(process.cwd(), "index.js")) as (id: string) => unknown;
    return buildJiebaProbe(
      req("@node-rs/jieba") as JiebaModuleLike,
      req("@node-rs/jieba/dict.js") as JiebaDictModuleLike,
    );
  } catch {
    return null;
  }
}

/**
 * 按配置解析切词策略（裁定 T3）。显式 `jieba` 不可用 → 回退 icu 并回传 warning（启动时 stderr 点名）；
 * `auto` 不可用 → 静默回退（auto 的预期结果）。回退永不抛错——tags 缺席不挡读取主线。
 */
export async function resolveTagTokenizer(
  choice: TagTokenizerChoice,
  probe: () => Promise<JiebaProbe | null> = loadJieba,
): Promise<{ tokenizer: WordTokenizer; warning?: string }> {
  if (choice === "icu") return { tokenizer: createIcuTokenizer() };
  let jieba: JiebaProbe | null = null;
  try {
    jieba = await probe();
  } catch {
    /* 探测外溢按未安装处理（与 loadJieba 内部同方向：回退不抛错） */
  }
  if (jieba) return { tokenizer: createJiebaTokenizer(jieba) };
  if (choice === "jieba") {
    return {
      tokenizer: createIcuTokenizer(),
      warning: 'tagTokenizer="jieba" 但 @node-rs/jieba 不可用（未安装或加载失败），已回退内置 ICU 切词',
    };
  }
  return { tokenizer: createIcuTokenizer() };
}
