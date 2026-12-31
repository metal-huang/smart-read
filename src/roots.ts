/**
 * 相对路径锚定：相对路径优先锚到客户端声明的 MCP roots 项目根。
 * - 恰好一个根命中 → 锚到该根；多根命中 → 歧义失败并列候选；零命中 → 文件不存在并列根列表。
 * - 客户端不支持 roots 或根列表为空 → 退回服务端 cwd 解析，并在 notices 声明最终绝对路径。
 * - 绝对路径直接解析，不查 roots。roots 仅作便利锚点，白名单仍作用于最终路径。
 *
 * 懒加载 + 进程级缓存：首次遇相对路径才发 roots/list，并发共享同一 Promise；收到 list_changed 通知后失效重取。
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { displayPath } from "./util/path/displayPath.js";

export type ResolvedPath = { ok: true; absPath: string; notice?: string } | { ok: false; reason: string };

/** 相对路径锚定接口；server 装配时注入 RootsAnchor，直接调 handler 的场景走 cwdAnchor */
export interface PathAnchor {
  resolvePath(rawPath: string): Promise<ResolvedPath>;
}

/** 无 roots 上下文时的默认锚点：相对路径按服务端 cwd 解析 */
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
    // 客户端声明 listChanged 才会发此通知；不声明时注册处理器也无害
    this.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
      this.rootsPromise = undefined;
    });
  }

  private roots(): Promise<string[]> {
    if (this.rootsPromise === undefined) {
      // listRoots 失败视同不支持，退回 cwd 分支
      this.rootsPromise = this.server
        .listRoots()
        .then((result) => rootsToPaths(result.roots))
        .catch(() => []);
    }
    return this.rootsPromise;
  }

  /** 对外展示路径统一过 displayPath（仅用于文案展示，文件 IO 仍用原 absPath） */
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
