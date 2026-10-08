/**
 * 运行时度量钩子 + 本地落盘（裁定 13）。
 *
 * 默认 sink 是空操作——本模块不得成为读取管线的功能依赖（PRD §2.3.6 限定：遥测是旁路观察）。
 * sink 由 Runtime 按实例持有（2026-10-06 缺陷 2b 修复）：每个服务实例按自己的配置装或不装，
 * 关态实例的请求一个字也不进别人的 sink——"关闭时行为完全不变"按实例成立。
 * （旧实现是模块级单例只装不拆：同进程第二个实例配置关遥测，请求仍落进第一个实例的落盘器。）
 * telemetry.ts 的 createFileSink 是唯一的落盘实现（默认关、用户配置开启、写失败静默）。
 */
import type { StructureLevel, ToolName } from "./types.js";

export interface RequestMetric {
  tool: ToolName;
  /** 版本戳（2026-10-02 裁定 31 无状态口径：不再记 session_id，版本对账只看戳） */
  doc_version?: string;
  /**
   * 结构化提取程度（2026-10-06 裁定 32，原 `mode`）：失败响应按实况值记录——
   * 旧口径下失败一律记plain_text，把"降级文档占比"这项统计污染了（本地工程台账『遥测链路与便利开关的三处缺陷及配套欠账』§三-1，不入库）。
   */
  structure_level: StructureLevel;
  /** 响应体 UTF-8 字节数（E1 2026-10-08，原 response_tokens 折算估算退役）——即"预算账本"的出口 */
  response_bytes: number;
  truncated: boolean;
  cache_hit: boolean;
  /** 文件绝对路径（仅元数据，永不记内容） */
  path?: string;
  /** 磁盘字节数（stat） */
  size_bytes?: number;
  /**
   * 本次响应的续读游标：section 是 content_offset（字符偏移），outline 是 outline_from_line（行号）。
   * 2026-10-06 由 continue_offset 改名——对外游标已随裁定 22⑤ 换行号语义，旧名会让读日志的人
   * 把 outline 的行号当字符偏移。无续读时字段缺省（JSONL 里这个键不出现），不是 0。
   */
  continue_cursor?: number;
  /** 解析耗时（毫秒），缓存命中时为 0 */
  parse_ms?: number;
  /**
   * 呈现形态：outline 印 form/encoding；search 复用此字段印命中条数与 limit/context 的生效值
   * （2026-10-06，查询词原文永不记——裁定 13"永不记文档内容"）；section 无此字段。
   */
  presentation?: string;
  /** 结构质量评分 [0,1]（outline 响应回带，其余工具无） */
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
