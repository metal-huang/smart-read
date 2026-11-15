/**
 * 可选编码探测器 `chardet` 的最小类型面（DESIGN 20261116 非UTF8编码处理 §四）。
 *
 * chardet 是**可选运行时依赖**：不进 dependencies/devDependencies，也不打进 dist（发布物零第三方编码库）。
 * 本声明只覆盖探针用到的 `detect` 入口；运行时包不存在时，动态 import/require 会失败并被探针按"不可用"
 * 处理——类型声明让编译期通过，正是"装了才用、没装回退"的零依赖写法。
 */
declare module "chardet" {
  export interface ChardetResult {
    encoding: string | null;
    confidence: number;
  }
  export function detect(buffer: Uint8Array): ChardetResult;
  const _default: { detect: typeof detect };
  export default _default;
}
