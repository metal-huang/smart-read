/**
 * Token 计数：js-tiktoken 精简入口 + cl100k_base 词表（设计 M2.5 §3.2-6，与 M1 §2.1 原文一致）。
 * 只引一个词表（1.1MB），不用 `encodingForModel`——它所在的主入口把六套词表全部打进包（2.3MB+）。
 * 词表加载异常时降级为 字符数/4 启发式，降级事实经 tokenEstimateMethod() 暴露给 file_meta。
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

/** 字符数/4 启发式（响应体计量与降级路径共用，零编码成本） */
export function estimateHeuristic(text: string): number {
  return Math.ceil(text.length / 4);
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
