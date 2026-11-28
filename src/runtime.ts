/**
 * 进程级运行态（2026-10-02 裁定 31：会话层整体退役，全面无状态化）：
 * 进程里只有两样共享物——解析缓存（ParseCache，按 docKey+版本材料键控）与访问边界（AccessPolicy，
 * 白名单 + 大小上限）。没有会话、没有 TTL、没有轨迹记账：版本一致性由 doc_version CAS 戳闭环
 * （裁定 30），调用方回传戳即是全部"状态"。
 * 测试一律显式传 configPath，免得开发者本人的 ~/.smartread/config.json 影响用例
 * （缺陷 2，2026-10-06：开了遥测的配置会让裸构造的实例往真实家目录写测试流量；
 * tests/bench 由 ESLint 规则 smart-read/no-bare-runtime 守门）。
 */
import { AccessPolicy } from "./accessPolicy.js";
import { noopMetricsSink, type MetricsSink } from "./metrics.js";
import { ParseCache } from "./session/parseCache.js";
import { createFileSink } from "./telemetry.js";
import { createIcuTokenizer, type WordTokenizer } from "./util/text/wordTokenizer.js";
import type { EncodingDetector } from "./pipeline/encodingDetector.js";

export class Runtime {
  /** 进程级解析缓存（裁定 2）：跨调用共享，TTL + 字节预算双闸 */
  readonly parseCache = new ParseCache();
  /** G3：访问边界（目录白名单 + 大小上限） */
  readonly policy: AccessPolicy;
  /**
   * 遥测 sink 按实例持有（2026-10-06 缺陷 2b）：本实例的配置开才装落盘器、关即是空操作——
   * 旧实现是模块级单例只装不拆，同进程第二个实例（配置关）的请求会继续写进第一个实例的 sink。
   */
  readonly metricsSink: MetricsSink;
  /**
   * 大纲 tags 的切词策略（DESIGN 20261009 裁定 T2/T3）：构造时先给内置 ICU（同步可用，
   * 测试与默认路径零开销）。生产入口（index.ts）在启动时按配置异步解析（jieba 探测是
   * 动态 import）后回填——解析在首个请求前完成，运行期只读。
   */
  tagTokenizer: WordTokenizer = createIcuTokenizer();
  /**
   * 可选编码探测器（DESIGN 20261116 非UTF8编码处理 §四）：默认 null = 未启用/不可用，非 UTF-8 走默认 GB18030。
   * 生产入口（index.ts 与 cli/main.ts）在启动时按配置异步解析（chardet 探测是动态 import）后回填——
   * 解析在首个请求前完成，运行期只读；配置取值在 policy.convenience.encodingDetector。
   */
  encodingDetector: EncodingDetector | null = null;

  constructor(options: { configPath?: string; metricsDir?: string; metricsSink?: MetricsSink } = {}) {
    this.policy = new AccessPolicy(options.configPath);
    // metricsDir 是测试隔离缝（落点改到临时目录）；生产不传，落点仍是 ~/.smartread/metrics（裁定 13）
    this.metricsSink =
      options.metricsSink ??
      (this.policy.convenience.telemetryEnabled ? createFileSink(options.metricsDir) : noopMetricsSink);
  }

  /** 每请求入口顺带回收空闲解析条目（惰性清扫，无后台定时器） */
  sweep(now: number = Date.now()): void {
    this.parseCache.sweepIdle(now);
  }
}
