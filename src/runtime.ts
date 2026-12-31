/**
 * 进程级运行态（无会话层）：仅持有解析缓存（ParseCache）、访问边界（AccessPolicy）、
 * 遥测 sink 与启动期解析的可选分词/编码探测器。版本一致性由请求中的 doc_version 承担。
 * 测试应显式传入 configPath，避免读取本机 `~/.smartread/config.json`（由 eslint 规则守门）。
 */
import { AccessPolicy } from "./accessPolicy.js";
import { noopMetricsSink, type MetricsSink } from "./metrics.js";
import { ParseCache } from "./session/parseCache.js";
import { createFileSink } from "./telemetry.js";
import { createIcuTokenizer, type WordTokenizer } from "./util/text/wordTokenizer.js";
import type { EncodingDetector } from "./pipeline/encodingDetector.js";

export class Runtime {
  /** 进程级解析缓存：跨调用共享，TTL + 字节预算双闸 */
  readonly parseCache = new ParseCache();
  /** 访问边界（目录白名单 + 文件大小上限） */
  readonly policy: AccessPolicy;
  /** 遥测 sink 按实例持有：配置开启时装载落盘器，关闭时为空操作 */
  readonly metricsSink: MetricsSink;
  /**
   * 大纲 tags 切词策略：构造时默认内置 ICU（同步可用）；
   * 生产入口在启动期按配置异步探测可选依赖后回填，运行期只读。
   */
  tagTokenizer: WordTokenizer = createIcuTokenizer();
  /**
   * 可选编码探测器：默认 null（非 UTF-8 走默认 GB18030）；
   * 生产入口在启动期按配置异步探测后回填，运行期只读。
   */
  encodingDetector: EncodingDetector | null = null;

  constructor(options: { configPath?: string; metricsDir?: string; metricsSink?: MetricsSink } = {}) {
    this.policy = new AccessPolicy(options.configPath);
    // metricsDir 仅用于测试隔离，生产默认落点为 ~/.smartread/metrics
    this.metricsSink =
      options.metricsSink ??
      (this.policy.convenience.telemetryEnabled ? createFileSink(options.metricsDir) : noopMetricsSink);
  }

  /** 每请求入口顺带回收空闲解析条目（惰性清扫，无后台定时器） */
  sweep(now: number = Date.now()): void {
    this.parseCache.sweepIdle(now);
  }
}
