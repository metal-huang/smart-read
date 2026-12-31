/**
 * 格式闸门：扩展名校验（.md / .markdown）与文件头魔数/NUL 密度二进制嗅探。
 * `firstBytes` 缺席时仅判扩展名（缓存命中路径写入前已完成魔数校验，无需重复嗅探）。
 */
import { extname, resolve } from "node:path";
import { displayPath } from "../util/path/displayPath.js";

export type DetectResult = { ok: true; absPath: string } | { ok: false; reason: string };

/** 嗅探取样长度：8KB 足够覆盖常见二进制文件头魔数 */
const HEAD_SAMPLE_BYTES = 8192;
/** 文本里 NUL 字节不该成比例出现；1% 用于区分结构化二进制与个别脏字节 */
const NUL_DENSITY_LIMIT = 0.01;

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

/** 取文件头样本（Buffer 视图，不复制） */
export function headSample(buf: Buffer): Buffer {
  return buf.subarray(0, Math.min(buf.length, HEAD_SAMPLE_BYTES));
}

function startsWith(head: Buffer, magic: number[]): boolean {
  return magic.every((byte, i) => head[i] === byte);
}

export function looksBinary(head: Buffer): boolean {
  if (head.length === 0) return false;
  // %PDF / ZIP（含 docx、jar）/ ELF：三种最常见的"伪装成文本"容器
  if (startsWith(head, [0x25, 0x50, 0x44, 0x46])) return true;
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) return true;
  if (startsWith(head, [0x7f, 0x45, 0x4c, 0x46])) return true;
  let nul = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) nul++;
  return nul / head.length > NUL_DENSITY_LIMIT;
}

export function detect(rawPath: string, firstBytes?: Buffer): DetectResult {
  const absPath = resolve(rawPath);
  const ext = extname(absPath).toLowerCase();
  if (!MARKDOWN_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `v1 supports only Markdown (.md / .markdown); received extension ${ext || "(none)"}: ${displayPath(absPath)}. Convert the file to .md, or use the native Read/Grep tools`,
    };
  }
  if (firstBytes && looksBinary(headSample(firstBytes))) {
    return {
      ok: false,
      reason: `The file header is binary rather than text; refusing to parse it as Markdown: ${displayPath(absPath)}. Verify the file type — save text as .md first; use the native Read/Grep tools for actual binaries such as images or archives`,
    };
  }
  return { ok: true, absPath };
}
