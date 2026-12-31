/**
 * 路径与物理文件身份规范化：供白名单校验与文档身份（doc_version、解析缓存键）共用。
 * 热路径优先用 stat 的 dev+ino（零增量系统调用），ino 不可用时退化回 realpath 规范化键。
 */
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/**
 * 路径规范化：逐段回退到最近的已存在祖先做 realpath，再拼回缺失尾段以拆解符号链接。
 */
export function canonicalize(input: string): string {
  const abs = resolve(input);
  const missing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return missing.length > 0 ? resolve(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs; // 一路向上都解析不了（盘根/不存在卷），按原样判
      missing.push(basename(cur));
      cur = parent;
    }
  }
}

/** Windows 大小写不敏感且正反斜杠混用，比对前统一小写；POSIX 分隔符由 path.relative 处理 */
export function matchKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * 文档路径身份键：拆解符号链接并按平台归一大小写。仅作内部身份键，对外展示保留原 absPath。
 */
export function identityKey(p: string): string {
  return matchKey(canonicalize(p));
}

/**
 * 热路径物理身份：直接取 stat 的 dev+ino（不引入额外 realpathSync 系统调用）；
 * ino 为 0 的卷（如部分网络盘或 exFAT）退化回 identityKey。
 */
export function identityFromStat(absPath: string, st: { dev: bigint; ino: bigint }): string {
  return st.ino === 0n ? identityKey(absPath) : `ino:${st.dev.toString(36)}:${st.ino.toString(36)}`;
}
