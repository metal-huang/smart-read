/**
 * Token 计数：js-tiktoken 精简入口 + cl100k_base 词表（设计 M2.5 §3.2-6，与 M1 §2.1 原文一致）。
 * 只引一个词表（1.1MB），不用 `encodingForModel`——它所在的主入口把六套词表全部打进包（2.3MB+）。
 * 词表加载异常时降级为下述启发式，降级事实经 tokenEstimateMethod() 暴露给 file_meta。
 */
import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

let encoder: Tiktoken | null = null;
let loadFailed = false;

function getEncoder(): Tiktoken | null {
  if (encoder || loadFailed) return encoder;
  try {
    encoder = new Tiktoken(cl100k_base);
  } catch {
    loadFailed = true;
  }
  return encoder;
}

/**
 * 进程启动时调用：把词表构建（实测约 0.4 秒）从"服务启动后第一次工具调用"挪到启动阶段。
 * 构建是同步的，故在 connect transport 之前调用一次即可，不存在半途混用两种计量口径的窗口。
 */
export function warmEncoder(): void {
  getEncoder();
}

/**
 * 零编码成本的 token 估算：CJK 逐字计、其余按字符数折算。
 *
 * 权重取"宁高不低"（预算封顶用它判断"装不装得下"，低估会超发）：实测 cl100k 下
 * 中文 1.1–1.2 token/字、纯西文 JSON 约 3.3 字符/token、大纲条目混合文本约 1.4 字符/token，
 * 故取 1.5 与 1/3，对三类样本的偏差分别为 +30%／+10%／−4%（中文虚高可接受，混合文本基本持平）。
 * 只用于"这次响应多大 / 这一窗装不装得下"，不作计费精度承诺（PRD §3.2 双口径条款）。
 */
const CJK_LIKE = /[\u3000-\u303f\u3040-\u30ff\u3300-\u33ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
const CJK_TOKENS_PER_CHAR = 1.5;
const OTHER_CHARS_PER_TOKEN = 3;

export function estimateHeuristic(text: string): number {
  const cjk = (text.match(CJK_LIKE) ?? []).length;
  return Math.ceil(cjk * CJK_TOKENS_PER_CHAR + (text.length - cjk) / OTHER_CHARS_PER_TOKEN);
}

export function tokenEstimateMethod(): "tiktoken" | "heuristic" {
  return getEncoder() ? "tiktoken" : "heuristic";
}

/** 精确编码：预算决策依赖的计量面（节级估算、全文总量、交付量）走这条 */
export function estimateTokens(text: string): number {
  const enc = getEncoder();
  if (!enc) return estimateHeuristic(text);
  try {
    return enc.encode(text).length;
  } catch {
    return estimateHeuristic(text);
  }
}
