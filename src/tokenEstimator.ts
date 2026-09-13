/**
 * Token 估算：优先 js-tiktoken（cl100k_base，BPE 数据打包在包内，离线零网络），
 * 加载异常时降级为 字符数/4 启发式（设计 §2.1）。
 * 估算方式通过 tokenEstimateMethod() 暴露，供 file_meta.token_estimate_method 标注。
 */
import { encodingForModel, type Tiktoken } from "js-tiktoken";

let encoder: Tiktoken | null = null;
let loadFailed = false;

function getEncoder(): Tiktoken | null {
  if (encoder) return encoder;
  if (loadFailed) return null;
  try {
    encoder = encodingForModel("gpt-4o"); // cl100k/o200k 系，数据已随包分发
  } catch {
    loadFailed = true;
  }
  return encoder;
}

/** 字符数/4 启发式（独立导出以便单测与降级路径复用） */
export function estimateHeuristic(text: string): number {
  return Math.ceil(text.length / 4);
}

export function tokenEstimateMethod(): "tiktoken" | "heuristic" {
  return getEncoder() ? "tiktoken" : "heuristic";
}

export function estimateTokens(text: string): number {
  const enc = getEncoder();
  if (!enc) return estimateHeuristic(text);
  try {
    return enc.encode(text).length;
  } catch {
    return estimateHeuristic(text);
  }
}
