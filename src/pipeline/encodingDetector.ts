/**
 * 可选编码探测器（chardet）探针。
 *
 * chardet 不进 dependencies/devDependencies、不打进 dist。探测顺序：先 `import("chardet")`
 * （覆盖包自身所在安装位置），失败再 `createRequire(join(homedir(), ".smartread", "package.json"))`
 * 从用户配置目录按字面量说明符加载（不从任意工作目录加载，防止未受信任仓库的 node_modules 执行代码）；
 * 两处都取不到即视为不可用，返回 null，绝不抛异常。
 */
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EncodingDetectorChoice } from "../accessPolicy.js";

/** chardet detect 的返回形态（confidence 缺省按 0 处理） */
export interface DetectResult {
  encoding: string | null;
  confidence: number;
}

/** 探测器适配缝：只依赖 detect 一个入口，便于测试打桩 */
export interface EncodingDetector {
  detect(bytes: Buffer): DetectResult;
}

interface ChardetFn {
  (buffer: Uint8Array): { encoding?: string | null; confidence?: number } | null;
}
/** chardet 导出形态：CJS 直挂 detect，或经 default 挂 */
interface ChardetLike {
  detect?: ChardetFn;
  default?: { detect?: ChardetFn };
}

function buildChardetProbe(mod: ChardetLike): EncodingDetector | null {
  const detectFn = mod.detect ?? mod.default?.detect;
  if (typeof detectFn !== "function") return null;
  return {
    detect(bytes: Buffer): DetectResult {
      const r = detectFn(bytes);
      return {
        encoding: r?.encoding ?? null,
        confidence: typeof r?.confidence === "number" ? r.confidence : 0,
      };
    },
  };
}

/**
 * chardet 探测：先 `import("chardet")`，失败再从 `~/.smartread` 解析兜底。
 * 两处都取不到即视为未安装，返回 null（绝不抛异常）。仅本模块内部使用。
 */
async function loadChardet(): Promise<EncodingDetector | null> {
  try {
    const mod = await import("chardet");
    const probe = buildChardetProbe(mod);
    if (probe) return probe;
  } catch {
    /* 落到 ~/.smartread 解析 */
  }
  try {
    // NodeRequire 的调用签名返回 any：收窄成 unknown 再按结构面断言
    const req = createRequire(join(homedir(), ".smartread", "package.json")) as (id: string) => unknown;
    return buildChardetProbe(req("chardet") as ChardetLike);
  } catch {
    return null;
  }
}

/**
 * 按配置解析探测器：`off` 从不加载；`chardet` 不可用时回退默认 GB18030 并回传 warning
 * （启动时输出到 stderr）；`auto` 装了就用、没装静默回退。探测异常永不外溢。
 */
export async function resolveEncodingDetector(
  choice: EncodingDetectorChoice,
  probe: () => Promise<EncodingDetector | null> = loadChardet,
): Promise<{ detector: EncodingDetector | null; warning?: string }> {
  if (choice === "off") return { detector: null };
  let detector: EncodingDetector | null = null;
  try {
    detector = await probe();
  } catch {
    /* 探测外溢按未安装处理（回退不抛错） */
  }
  if (detector) return { detector };
  if (choice === "chardet") {
    return {
      detector: null,
      warning:
        'encodingDetector="chardet" but chardet is unavailable (not installed or failed to load); falling back to GB18030 for non-UTF-8 files',
    };
  }
  return { detector: null };
}
