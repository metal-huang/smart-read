/**
 * 可选编码探测器 `chardet` 的最小类型声明（不进 dependencies 也不打进 dist，仅覆盖探针使用的 `detect` 接口）。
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
