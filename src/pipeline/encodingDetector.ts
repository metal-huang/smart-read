/**
 * 可选编码探测器（chardet）探针（DESIGN 20261116 非UTF8编码处理 §四）。
 *
 * 照 `src/search/wordTokenizer.ts` 的 jieba 探针写：chardet **不进 dependencies/devDependencies、
 * 不打进 dist**（发布物仍不带任何第三方编码库）。探测顺序——先 `import("chardet")`（覆盖同仓
 * node_modules），失败再 `createRequire(用户 cwd)` 按字面量说明符 require（覆盖用户在自己的项目
 * 目录装包、server 以该项目为 cwd 启动）；两处都取不到即视为不可用，返回 null——绝不抛异常，
 * 探测失败是预期分支不是错误。测试用假探针打桩，不真装 chardet。
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import type { EncodingDetectorChoice } from "../accessPolicy.js";

/** chardet detect 的返回形态（confidence 缺省按 0 处理） */
export interface DetectResult {
  encoding: string | null;
  confidence: number;
}

/** 探测器适配缝：只依赖 detect 一个入口，测试用假探针打桩，不真装包也能测派发与回退 */
export interface EncodingDetector {
  detect(bytes: Buffer): DetectResult;
}

interface ChardetFn {
  (buffer: Uint8Array): { encoding?: string | null; confidence?: number } | null;
}
/** chardet 导出形态：CJS 直挂 detect，或经 default 挂（两代 interop 都兜住） */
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
 * chardet 探测：先 `import("chardet")`（字面量，红线可核对），失败再 createRequire(cwd) 兜底。
 * 两处都取不到即视为未安装，返回 null（绝不抛异常）。仅本模块内部使用（knip 死导出闸不认无外部引用的导出）。
 */
async function loadChardet(): Promise<EncodingDetector | null> {
  try {
    const mod = await import("chardet");
    const probe = buildChardetProbe(mod);
    if (probe) return probe;
  } catch {
    /* 落到 cwd 解析 */
  }
  try {
    // NodeRequire 的调用签名返回 any：收窄成 unknown 再按结构面断言，红线 lint 可核对
    const req = createRequire(join(process.cwd(), "index.js")) as (id: string) => unknown;
    return buildChardetProbe(req("chardet") as ChardetLike);
  } catch {
    return null;
  }
}

/**
 * 按配置解析探测器（照 `resolveTagTokenizer`）：`off` 从不加载；`chardet` 不可用 ⇒ 回退默认 GB18030
 * 并回传 warning（启动时 stderr 点名）；`auto` 装了就用、没装静默回退。探测溢出永不抛错。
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
      warning: 'encodingDetector="chardet" 但 chardet 不可用（未安装或加载失败），非 UTF-8 文件回退按 GB18030 解码',
    };
  }
  return { detector: null };
}
