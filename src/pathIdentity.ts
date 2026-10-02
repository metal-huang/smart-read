/**
 * 路径身份规范化（2026-10-02 产品主人裁定：同一份物理文件身份只有一个）。
 *
 * 这两个函数原先长在 accessPolicy.ts 里只服务白名单；文档身份（doc_version、解析缓存键、
 * 漂移比对）此前算的是路径字符串，Windows 大小写变体让同一文件算出两个编号（假漂移/真漂移漏报），
 * 故提到这里共享：白名单与文档身份用同一把尺子，checkPath 的行为一字不动。
 */
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/**
 * 目标路径的"真实身份"：逐段回退到最近的已存在祖先做 realpath，再把尾段接回。
 * 待读文件可能尚未创建（写场景 v1 没有，但路径解析不能因此崩），符号链接逃逸也在这一步被拆掉。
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

/** Windows 大小写不敏感且正反斜杠混用，比对前统一小写；POSIX 只统一分隔符由 path.relative 负责 */
export function matchKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * 文档身份键：符号链接别名由 canonicalize 拆掉、Windows 大小写/斜杠变体由 matchKey 归一。
 * 只当身份用——对外展示（file_meta.path、hint）仍用调用方给的那一份 absPath。
 */
export function identityKey(p: string): string {
  return matchKey(canonicalize(p));
}
