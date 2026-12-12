/**
 * 路径身份规范化（2026-10-02 开发者裁定：同一份物理文件身份只有一个）。
 *
 * 这两个函数原先长在 accessPolicy.ts 里只服务白名单；文档身份（doc_version、解析缓存键、
 * 漂移比对）此前算的是路径字符串，Windows 大小写变体让同一文件算出两个编号（假漂移/真漂移漏报），
 * 故提到这里共享：白名单与文档身份用同一把尺子，checkPath 的行为一字不动。
 * 2026-10-06 复审修订：热路径身份改走 stat 的 dev+ino（identityFromStat，零增量系统调用），
 * realpath 形态只在 ino 报不出的卷上作退化档保留。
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

/**
 * 热路径身份（2026-10-06 对抗审查 P0-1）：stat 的 dev+ino 本身就是物理身份——NTFS 文件索引号
 * 随文件不随路径（改名不变；大小写/斜杠变体是同一文件，符号链接由 stat 跟随到目标，天然同号），
 * 而 stat 在每请求的版本材料里本来就付（orchestrate/docLoad.ts），identityKey 的 realpathSync
 * （本机实测 ≈0.03ms/次，2026-10-06）是纯增量开销——f1154d9 把它加进每请求后六个稳态测试项一致
 * 抬高 0.05~0.1ms。ino 为 0 的卷（exFAT、部分网络盘报不出文件索引）退化回 identityKey：宁可慢，不可错。
 * 失败方向写明白：文件删除重建恰好复用 ino 且 mtime+size 全同 ⇒ 版本戳相同 ⇒ 可能喂旧缓存——
 * 这与 2026-10-02 前按路径字符串算身份的暴露面相同，且 mtime 恰整秒的分层戳走全文内容哈希兜底。
 */
export function identityFromStat(absPath: string, st: { dev: bigint; ino: bigint }): string {
  return st.ino === 0n ? identityKey(absPath) : `ino:${st.dev.toString(36)}:${st.ino.toString(36)}`;
}
