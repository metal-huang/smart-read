/**
 * 文本解码（字节 → 文本，零强制依赖）。
 *
 * 固定顺序：
 *   1. BOM 嗅探：EF BB BF → UTF-8、FF FE → UTF-16LE、FE FF → UTF-16BE（均剥 BOM）；UTF-32 明确拒读。
 *   2. 无 BOM：`TextDecoder("utf-8", { fatal: true })` 严格解码（合法 UTF-8 不加 notice）。
 *   3. 严格 UTF-8 失败：可选探测器启用且结果命中白名单、置信度 ≥ 0.6 时采用，否则回退 GB18030；
 *      GB18030 也解不了则业务失败，绝不返回乱码。
 *
 * BOM 嗅探须先于 `looksBinary`（UTF-16 含 NUL 易被误判二进制）；非 UTF-8 解码附带英文 notice。
 */
import type { EncodingDetectorChoice } from "../accessPolicy.js";
import type { DetectResult, EncodingDetector } from "./encodingDetector.js";

export interface DecodeOptions {
  /** 已解析的探测器；null = 不可用/未开启 */
  detector: EncodingDetector | null;
  /** 配置取值：off 不加载探测；chardet/auto 才允许用探测结果 */
  choice: EncodingDetectorChoice;
}

type BomEncoding = "UTF-8" | "UTF-16LE" | "UTF-16BE" | "UTF-32LE" | "UTF-32BE";

export interface BomHit {
  encoding: BomEncoding;
  /** BOM 字节长度（剥掉它再解码） */
  offset: number;
  /** UTF-32 能识别但不支持，用于明确拒读 */
  unsupported?: boolean;
}

export type DecodeResult =
  { ok: true; text: string; encoding: string; notice?: string } | { ok: false; reason: string };

/** 可信编码白名单：键为归一化编码名，值为 TextDecoder 标签 */
const TRUSTED_ENCODINGS: Record<string, string> = {
  UTF_8: "UTF-8",
  UTF_16LE: "UTF-16LE",
  UTF_16BE: "UTF-16BE",
  GB18030: "GB18030",
  GBK: "GBK",
  BIG5: "Big5",
  SHIFT_JIS: "Shift_JIS",
  EUC_JP: "EUC-JP",
  EUC_KR: "EUC-KR",
  WINDOWS_1252: "windows-1252",
  ISO_8859_1: "ISO-8859-1",
};

/** 采用探测编码的最低置信度 */
const MIN_CONFIDENCE = 0.6;

/** 编码名归一化：大写并把 - _ 空格折成单一 _，只服务白名单查表 */
function normalizeKey(encoding: string): string {
  return encoding
    .trim()
    .toUpperCase()
    .replace(/[-_ ]+/g, "_");
}

/** 探测报出的编码 → 可信白名单里的直印名；不在表内返回 null（视为不可靠） */
function trustedEncoding(encoding: string | null): string | null {
  if (!encoding) return null;
  return TRUSTED_ENCODINGS[normalizeKey(encoding)] ?? null;
}

/**
 * BOM 表（按前缀匹配，顺序即优先级）。UTF-32 的 4 字节判定必须排在 UTF-16 之前，
 * 避免 FF FE 00 00 被 2 字节 UTF-16LE 误匹配。
 */
const BOMS: ReadonlyArray<{ sig: readonly number[]; encoding: BomEncoding; offset: number; unsupported?: boolean }> = [
  { sig: [0xff, 0xfe, 0x00, 0x00], encoding: "UTF-32LE", offset: 4, unsupported: true },
  { sig: [0x00, 0x00, 0xfe, 0xff], encoding: "UTF-32BE", offset: 4, unsupported: true },
  { sig: [0xef, 0xbb, 0xbf], encoding: "UTF-8", offset: 3 },
  { sig: [0xff, 0xfe], encoding: "UTF-16LE", offset: 2 },
  { sig: [0xfe, 0xff], encoding: "UTF-16BE", offset: 2 },
];

/** BOM 嗅探（先于 looksBinary）。命中返回编码与 BOM 长度，否则 null；UTF-32 带 unsupported 标记 */
export function sniffBom(bytes: Buffer): BomHit | null {
  for (const bom of BOMS) {
    if (bytes.length >= bom.sig.length && bom.sig.every((b, i) => bytes[i] === b)) {
      return bom.unsupported
        ? { encoding: bom.encoding, offset: bom.offset, unsupported: true }
        : { encoding: bom.encoding, offset: bom.offset };
    }
  }
  return null;
}

/** 按指定标签严格解码；失败返回 null（用于逐档试探，而不是直接抛） */
function tryDecode(bytes: Buffer, label: string): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 置信度格式化：向下取整到两位（避免 0.599 四舍五入成 0.6 造成跨阈值误解）；
 * 非有限数字（NaN/Infinity）返回 null，由调用方省略。
 */
function formatConfidence(confidence: number): string | null {
  if (!Number.isFinite(confidence)) return null;
  return String(Math.floor(confidence * 100) / 100);
}

/** 置信度括注：有限数字印 ` (confidence <floor2>)`，非有限返回空串 */
function confidenceClause(confidence: number): string {
  const shown = formatConfidence(confidence);
  return shown === null ? "" : ` (confidence ${shown})`;
}

/** 探测采用成功时的 notice（置信度非有限时省略该段） */
function detectedNotice(encoding: string, confidence: number): string {
  return `File was not valid UTF-8; detected ${encoding}${confidenceClause(confidence)} and decoded accordingly`;
}

/** 回退默认 GB18030 时的 notice：探测可用带检测结果，不可用提示可安装 chardet 并设 auto */
function gb18030Notice(detected: DetectResult | null): string {
  const base = "File was not valid UTF-8; decoded as GB18030";
  if (detected && detected.encoding) {
    return `${base}. The encoding detector reported ${detected.encoding}${confidenceClause(detected.confidence)} but it was not trusted, so GB18030 was used instead`;
  }
  return `${base}. To detect other legacy encodings such as Big5 or Shift-JIS, install the optional chardet package and set encodingDetector to auto`;
}

/** BOM 命中：UTF-32 明确拒读；UTF-8/UTF-16 剥 BOM 后严格解码（UTF-8 不加 notice，UTF-16 加 notice） */
function decodeWithBom(bytes: Buffer, bom: BomHit): DecodeResult {
  if (bom.unsupported) {
    return {
      ok: false,
      reason: `The file starts with a ${bom.encoding} byte-order mark; only UTF-8 and UTF-16 are supported, UTF-32 is not. Save it as UTF-8 and retry`,
    };
  }
  const label = bom.encoding === "UTF-8" ? "utf-8" : bom.encoding === "UTF-16LE" ? "utf-16le" : "utf-16be";
  const text = tryDecode(bytes.subarray(bom.offset), label);
  if (text === null) {
    return {
      ok: false,
      reason: `The file starts with a ${bom.encoding} byte-order mark but its content is not valid ${bom.encoding}`,
    };
  }
  if (bom.encoding === "UTF-8") return { ok: true, text, encoding: "UTF-8" };
  // 正常 UTF-16 文本不含 U+0000；若解出 NUL，判为疑似非 UTF-16 拒读
  if (text.includes("\u0000")) {
    return {
      ok: false,
      reason: `The file starts with a ${bom.encoding} byte-order mark but decodes to text containing NUL characters, so it is likely not valid ${bom.encoding}; refusing to return unreliable text`,
    };
  }
  return { ok: true, text, encoding: bom.encoding, notice: `File decoded from ${bom.encoding}` };
}

/** 探测（仅当探测器可用且配置非 off）；探测抛错按不可用处理 */
function detectIfEnabled(bytes: Buffer, opts: DecodeOptions): DetectResult | null {
  if (!opts.detector || (opts.choice !== "chardet" && opts.choice !== "auto")) return null;
  try {
    return opts.detector.detect(bytes);
  } catch {
    return null;
  }
}

/** 严格 UTF-8 失败后的分流：可信探测 → 该编码；否则默认 GB18030；再失败 = 业务失败 */
function decodeLegacy(bytes: Buffer, opts: DecodeOptions): DecodeResult {
  const detected = detectIfEnabled(bytes, opts);
  if (detected) {
    const label = trustedEncoding(detected.encoding);
    if (label !== null && detected.confidence >= MIN_CONFIDENCE) {
      const text = tryDecode(bytes, label);
      if (text !== null) {
        return { ok: true, text, encoding: label, notice: detectedNotice(label, detected.confidence) };
      }
    }
  }
  const gb = tryDecode(bytes, "GB18030");
  if (gb !== null) return { ok: true, text: gb, encoding: "GB18030", notice: gb18030Notice(detected) };
  return {
    ok: false,
    reason: "The file is not valid UTF-8 and could not be decoded as GB18030 either; refusing to return garbled text",
  };
}

/**
 * 解码字节（对外唯一入口）。BOM 命中直接按 BOM 编码解码；无 BOM 走严格 UTF-8 → GB18030/探测。
 * 调用方须在无 BOM 时先跑 `looksBinary`（BOM 命中跳过）。失败只带原因，路径由调用方补。
 */
export function decodeBytes(bytes: Buffer, opts: DecodeOptions): DecodeResult {
  const bom = sniffBom(bytes);
  if (bom) return decodeWithBom(bytes, bom);
  const utf8 = tryDecode(bytes, "utf-8");
  if (utf8 !== null) return { ok: true, text: utf8, encoding: "UTF-8" };
  return decodeLegacy(bytes, opts);
}
