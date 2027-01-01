/**
 * 运行时度量钩子（旁路观察，不作为读取管线的功能依赖）。
 * sink 由 Runtime 按实例持有：关闭时为 noopMetricsSink，开启时使用 telemetry.ts 的落盘实现。
 */
import type { StructureLevel, ToolName } from "./types.js";

export interface RequestMetric {
  tool: ToolName;
  /** 文档版本戳 */
  doc_version?: string;
  /** 结构化提取程度（成功与失败响应均按实况记录） */
  structure_level: StructureLevel;
  /** payload JSON 的 UTF-8 字节数 */
  response_bytes: number;
  truncated: boolean;
  cache_hit: boolean;
  /** 文件绝对路径（仅元数据，永不记文档内容） */
  path?: string;
  /** 磁盘字节数（stat） */
  size_bytes?: number;
  /** 续读游标：section 为字符偏移，outline 为行号；无续读时缺省 */
  continue_cursor?: number;
  /** 解析与按需索引补建耗时（毫秒），完全复用已缓存产物时为 0 */
  parse_ms?: number;
  /** 呈现形态：outline 记 form/encoding；search 记命中数与生效参数（永不记查询原文）；section 缺省 */
  presentation?: string;
  /** 结构质量评分 [0,1]（仅 outline 响应回带） */
  score?: number;
}

export interface MetricsSink {
  record(metric: RequestMetric): void;
}

/** 默认空操作：遥测关闭时的 sink，读取行为与"没有遥测"完全一致 */
export const noopMetricsSink: MetricsSink = { record: () => {} };

export function recordMetric(sink: MetricsSink, metric: RequestMetric): void {
  // 旁路观察不得影响读取：落盘 sink 抛什么（磁盘满、权限、编码）都在这里吞掉
  try {
    sink.record(metric);
  } catch {
    /* 静默 */
  }
}
