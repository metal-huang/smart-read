/**
 * 词级切词策略：大纲 tags 的候选词来源。
 *
 * 与 search 的 bigram 切分（tokenizer.ts）分工：bigram 服务检索，这里服务对外展示的 tags。
 * 英文词元行为与 tokenizer.tokenize 一致，只有 CJK run 交给词级切分策略。
 * 内置 `icu` 使用 Node Intl.Segmenter（零额外依赖）；可选 `jieba` 探测 @node-rs/jieba，
 * 装了才用、没装回退 icu。
 */
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { CJK_RUN } from "../util/text/tokenizer.js";
import {
  createIcuTokenizer,
  makeWords,
  type TagTokenizerChoice,
  type WordTokenizer,
} from "../util/text/wordTokenizer.js";

/** jieba 适配缝：只依赖 cut 一个入口，便于测试打桩 */
export interface JiebaProbe {
  cut(text: string): string[];
}

/** jieba 可能吐出标点/空白/拉丁碎片，只保留整段 CJK run 内的词 */
export function createJiebaTokenizer(probe: JiebaProbe): WordTokenizer {
  return { name: "jieba", words: makeWords((run) => probe.cut(run).filter((w) => w.length > 0 && CJK_RUN.test(w))) };
}

/** jieba v2 的最小结构面 */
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
 * jieba v2 使用 `Jieba.withDict(dict)` 带词典实例化后调用 `instance.cut(text)`。
 * 兼容直接导出与 CJS interop 的 default 形态。
 */
function buildJiebaProbe(jiebaMod: JiebaModuleLike, dictMod: JiebaDictModuleLike): JiebaProbe | null {
  const Ctor = jiebaMod.Jieba ?? jiebaMod.default?.Jieba;
  const dict = dictMod.dict ?? dictMod.default?.dict;
  if (!Ctor || typeof Ctor.withDict !== "function" || !dict) return null;
  const instance = Ctor.withDict(dict);
  return { cut: (text: string) => instance.cut(text) };
}

/**
 * jieba 探测：先 `import("@node-rs/jieba")`（覆盖包自身所在安装位置），
 * 失败再 `createRequire(join(homedir(), ".smartread", "package.json"))` 从用户配置目录
 * 按字面量说明符加载（不从任意工作目录加载，防止未受信任仓库的 node_modules 执行代码）。
 * 两处都取不到即视为未安装，返回 null，绝不抛异常。
 */
export async function loadJieba(): Promise<JiebaProbe | null> {
  try {
    const [mod, dictMod] = await Promise.all([import("@node-rs/jieba"), import("@node-rs/jieba/dict.js")]);
    const probe = buildJiebaProbe(mod, dictMod);
    if (probe) return probe;
  } catch {
    /* 落到 ~/.smartread 解析 */
  }
  try {
    // NodeRequire 的调用签名返回 any：收窄成 unknown 再按结构面断言
    const req = createRequire(join(homedir(), ".smartread", "package.json")) as (id: string) => unknown;
    return buildJiebaProbe(
      req("@node-rs/jieba") as JiebaModuleLike,
      req("@node-rs/jieba/dict.js") as JiebaDictModuleLike,
    );
  } catch {
    return null;
  }
}

/**
 * 按配置解析切词策略：显式 `jieba` 不可用时回退 icu 并回传 warning（启动时输出到 stderr）；
 * `auto` 不可用时静默回退。回退永不抛错。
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
    /* 探测外溢按未安装处理（回退不抛错） */
  }
  if (jieba) return { tokenizer: createJiebaTokenizer(jieba) };
  if (choice === "jieba") {
    return {
      tokenizer: createIcuTokenizer(),
      warning:
        'tagTokenizer="jieba" but @node-rs/jieba is unavailable (not installed or failed to load); falling back to built-in ICU segmentation',
    };
  }
  return { tokenizer: createIcuTokenizer() };
}
