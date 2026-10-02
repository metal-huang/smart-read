/**
 * 进程级运行态（2026-10-02 裁定 31：会话层整体退役，全面无状态化）：
 * 进程里只有两样共享物——解析缓存（ParseCache，按 docKey+版本材料键控）与访问边界（AccessPolicy，
 * 白名单 + 大小上限）。没有会话、没有 TTL、没有轨迹记账：版本一致性由 doc_version CAS 戳闭环
 * （裁定 30），调用方回传戳即是全部"状态"。
 * 测试一律显式传 configPath，免得开发者本人的 ~/.smartread/config.json 影响用例。
 */
import { AccessPolicy } from "./accessPolicy.js";
import { ParseCache } from "./session/parseCache.js";

export class Runtime {
  /** 进程级解析缓存（裁定 2）：跨调用共享，TTL + 字节预算双闸 */
  readonly parseCache = new ParseCache();
  /** G3：访问边界（目录白名单 + 大小上限） */
  readonly policy: AccessPolicy;

  constructor(options: { configPath?: string } = {}) {
    this.policy = new AccessPolicy(options.configPath);
  }

  /** 每请求入口顺带回收空闲解析条目（惰性清扫，无后台定时器） */
  sweep(now: number = Date.now()): void {
    this.parseCache.sweepIdle(now);
  }
}
