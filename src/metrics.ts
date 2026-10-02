/**
 * 运行时度量钩子 + 本地落盘（裁定 13）。
 *
 * 默认 sink 是空操作——本模块不得成为读取管线的功能依赖（PRD §2.3.6 限定：遥测是旁路观察）。
 * telemetry.ts 通过 setMetricsSink 接入本地 JSONL 落盘（默认关、用户配置开启、写失败静默）。
 */
import type { Mode, ToolName } from "./types.js";

export interface RequestMetric {
  tool: ToolName;
  /** 版本戳（2026-10-02 裁定 31 无状态口径：不再记 session_id，版本对账只看戳） */
  doc_version?: string;
  mode: Mode;
  /** 响应体 token 估算值——即"预算账本"的出口 */
  response_tokens: number;
  truncated: boolean;
  cache_hit: boolean;
  /** 文件绝对路径（仅元数据，永不记内容） */
  path?: string;
  /** 磁盘字节数（stat） */
  size_bytes?: number;
  /** 本次响应的续读游标（content_offset 或 outline_from_line），无续读为 0 */
  continue_offset?: number;
  /** 解析耗时（毫秒），缓存命中时为 0 */
  parse_ms?: number;
  /** 呈现形态（outline 的 form/encoding，section/status 无此字段） */
  presentation?: string;
  /** 结构质量评分 [0,1]（outline 响应回带，其余工具无） */
  score?: number;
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
