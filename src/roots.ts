/**
 * 相对路径锚定（2026-10-01 裁定 29）：相对路径优先锚到**客户端声明的项目根**（MCP roots 机制）。
 *
 * 语义（裁定原文要点）：
 * 1. 客户端支持 roots 且根列表非空：相对路径在恰好一个根下文件存在 → 锚到该根；多个根下都存在
 *    → in-band 失败（歧义，列候选绝对路径）；零命中 → 文件不存在失败（响应包装列根列表）。
 * 2. 客户端不支持 roots、或根列表为空：退回服务端 cwd 解析（旧行为），且响应 notices 必须声明
 *    「相对路径已按服务端工作目录解析为 <绝对路径>」——调用方看不见服务端 cwd，这句声明是它能核对
 *    的唯一通道（裁定 28 复核残留问题 A）。
 * 3. 绝对路径完全照旧，不查 roots（一次 roots/list 往返都不付）。
 * 4. roots 是便利锚点不是安全边界：白名单 checkPath 照旧作用于解析后的最终路径，两者不合并。
 *
 * 实现形态：懒加载 + 进程级缓存（stdio 一进程一客户端）。首次遇到相对路径才发 roots/list，
 * 并发调用共等同一个 Promise；接到 notifications/roots/list_changed 即作废缓存下次重取。
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { displayPath } from "./util/path/displayPath.js";

export type ResolvedPath = { ok: true; absPath: string; notice?: string } | { ok: false; reason: string };

/** router 侧的锚定接口；server 装配时注入 RootsAnchor，直接调 handler 的测试走 cwdAnchor */
export interface PathAnchor {
  resolvePath(rawPath: string): Promise<ResolvedPath>;
}

/** 无 roots 上下文时的旧行为：相对路径按服务端 cwd 解析（不追加 notice，供进程外直接调用 handler 的场景） */
export const cwdAnchor: PathAnchor = {
  resolvePath: (rawPath) => Promise.resolve({ ok: true, absPath: resolve(rawPath) }),
};

/** 只收 file:// 协议的根；Windows 的 `file:///D:/...` 由 fileURLToPath 处理 */
function rootsToPaths(roots: Array<{ uri: string; name?: string }>): string[] {
  const paths: string[] = [];
  for (const root of roots) {
    if (!root.uri.startsWith("file:")) continue;
    try {
      paths.push(fileURLToPath(root.uri));
    } catch {
      // 畸形 URI 跳过，不影响其它根
    }
  }
  return [...new Set(paths)];
}

export class RootsAnchor implements PathAnchor {
  /** undefined=未取过；进行中与已完成的取根共用同一个 Promise，并发调用不重复发 roots/list */
  private rootsPromise: Promise<string[]> | undefined;

  constructor(private readonly server: Server) {
    // 客户端声明 listChanged 才会发这个通知；不声明时注册处理器也无害（收不到而已）
    this.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
      this.rootsPromise = undefined;
    });
  }

  private roots(): Promise<string[]> {
    if (this.rootsPromise === undefined) {
      // listRoots 在不支持 roots 的客户端上会拒；任何取根失败都视同"不支持"，退回 cwd 分支
      this.rootsPromise = this.server
        .listRoots()
        .then((result) => rootsToPaths(result.roots))
        .catch(() => []);
    }
    return this.rootsPromise;
  }

  /**
   * 响应包装文案里印出的路径一律过 displayPath（2026-10-07 台账 P2 #17）：notice/reason 与 hint 同为响应包装
   * 内容，win32 下原样印反斜杠等于诱导 AI 抄录会蒸发的单反斜杠路径——与 qPath 同一把安全化的尺。
   * absPath 本体不动（文件 IO 用真实路径），只安全化印出去的字符串。
   */
  async resolvePath(rawPath: string): Promise<ResolvedPath> {
    if (isAbsolute(rawPath)) return { ok: true, absPath: resolve(rawPath) };

    const supportsRoots = this.server.getClientCapabilities()?.roots !== undefined;
    const roots = supportsRoots ? await this.roots() : [];
    if (roots.length === 0) {
      const absPath = resolve(rawPath);
      return {
        ok: true,
        absPath,
        notice: `Relative path resolved against the server working directory: ${displayPath(absPath)}`,
      };
    }

    const hits = [...new Set(roots.map((root) => resolve(root, rawPath)).filter((p) => existsSync(p)))];
    if (hits.length === 1) return { ok: true, absPath: hits[0] };
    if (hits.length > 1) {
      return {
        ok: false,
        reason: `Relative path "${rawPath}" exists under multiple project roots: ${hits.map((h) => displayPath(h)).join(", ")}. The server will not guess which one you mean; retry with an absolute path`,
      };
    }
    return {
      ok: false,
      reason: `Relative path "${rawPath}" does not exist under any client-declared project root (roots: ${roots.map((r) => displayPath(r)).join(", ")}). Check the path spelling, or use an absolute path`,
    };
  }
}
