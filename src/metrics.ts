/**
 * 运行时度量钩子（裁定 13 的 M2.5 侧义务：只留接口，不落实现）。
 *
 * 默认 sink 是空操作——本模块不得成为读取管线的功能依赖（PRD §2.3.6 限定：遥测是旁路观察）。
 * M3 的 telemetry.ts 通过 setMetricsSink 接入本地 JSONL 落盘（默认关、用户配置开启、写失败静默）。
 */
import type { Mode, ToolName } from "./types.js";

export interface RequestMetric {
  tool: ToolName;
  session_id: string;
  document_id?: string;
  mode: Mode;
  /** 响应体 token 估算值——即"预算账本"的出口 */
  response_tokens: number;
  truncated: boolean;
  cache_hit: boolean;
}

export interface MetricsSink {
  record(metric: RequestMetric): void;
}

let sink: MetricsSink = { record: () => {} };

export function setMetricsSink(next: MetricsSink): void {
  sink = next;
}

export function recordMetric(metric: RequestMetric): void {
  // 旁路观察不得影响读取：M3 的落盘 sink 抛什么（磁盘满、权限、编码）都在这里吞掉
  try {
    sink.record(metric);
  } catch {
    /* 静默 */
  }
}
