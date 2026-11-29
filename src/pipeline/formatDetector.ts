/**
 * 格式闸门（M1 设计 §4.2 冻结签名 + M2.5 §7.3 G1）：扩展名 + 魔数嗅探。
 * 实测过 F 组之前的现状：任意文件皆可读且内容原样返回，`.env` 里的密钥会被当 Markdown 送出——
 * 这是 AC-3 拒绝路径上真实存在的越权读取面，故 G1 自 M3 提前到本轮。
 *
 * `firstBytes` 缺席时只判扩展名：解析缓存命中路径不读文件（裁定 2 / F6），
 * 而"能进缓存"的条目在写入时已过魔数检查，重复嗅探没有信息量。
 */
import { extname, resolve } from "node:path";
import { displayPath } from "../util/path/displayPath.js";

export type DetectResult = { ok: true; absPath: string } | { ok: false; reason: string };

//2026-10-06 裁定 32：`reason` 即业务失败响应的 `error` 文案（原文照搬，闸门判定与措辞一字未动）。
// 非 .md 拒读与二进制嗅探拒读都属于"没读到文件"，故对应响应的 structure_level 恒为 `none`（DESIGN §3.2 第8/12 项）。

/** 嗅探取样长度：8KB 足够覆盖任何文件头部的魔数与文件表结构 */
const HEAD_SAMPLE_BYTES = 8192;
/** 文本里 NUL 字节不该成比例出现；1% 是"结构化二进制"与"个别脏字节"的分界 */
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
