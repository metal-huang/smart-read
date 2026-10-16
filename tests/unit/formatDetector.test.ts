/**
 * 格式闸门单测（设计 M2.5 §7.3 G1，M1 §4.2 冻结签名）：扩展名白名单 + 有界魔数嗅探。
 */
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { detect, headSample, looksBinary } from "../../src/pipeline/formatDetector.js";
import { expectDisplayPath } from "../helpers/paths.js";

const mdBytes = Buffer.from("# 标题\n\n正文。\n", "utf8");
const zipHead = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zipbody")]);
const elfHead = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(8)]);

describe("G1① 扩展名闸门（不碰文件系统）", () => {
  it("Markdown 后缀放行（含大小写变体），并回带解析后的绝对路径", () => {
    for (const p of ["/a/doc.md", "/a/DOC.MD", "/a/doc.markdown", "/a/读我.Md"]) {
      const r = detect(p);
      expect(r.ok).toBe(true);
    }
    const r = detect("doc.md");
    if (!r.ok) throw new Error("应放行");
    expect(r.absPath.length).toBeGreaterThan("doc.md".length); // 已解析为绝对路径
  });

  it("非 Markdown 一律拒绝，原因里给出扩展名与原生工具备份", () => {
    const cases: Array<[string, string]> = [
      ["/a/secret.env", ".env"],
      ["/a/README", "(none)"],
      ["/a/tool.py", ".py"],
      ["/a/report.pdf", ".pdf"],
      ["/a/notes.txt", ".txt"],
    ];
    for (const [path, ext] of cases) {
      const r = detect(path);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.reason).toContain("supports only Markdown");
      expect(r.reason).toContain(ext);
      expect(r.reason).toContain("native Read/Grep"); // §10.1 采纳项：卡死不如走原生
    }
  });
});

describe("G1② 魔数嗅探（防二进制伪装 .md）", () => {
  it("PDF / ZIP / ELF 头部即拒", () => {
    expect(looksBinary(Buffer.from("%PDF-1.4\n\u0000\u0001", "binary"))).toBe(true);
    expect(looksBinary(zipHead)).toBe(true);
    expect(looksBinary(elfHead)).toBe(true);
  });

  it("NUL 密度超阈值判二进制；正常中英混排文本不判", () => {
    expect(looksBinary(Buffer.alloc(4096, 0))).toBe(true);
    expect(looksBinary(mdBytes)).toBe(false);
  });

  it("空文件不是二进制（该走空文件降级路径，而不是格式拒绝）", () => {
    expect(looksBinary(Buffer.alloc(0))).toBe(false);
    expect(detect("/a/empty.md", Buffer.alloc(0)).ok).toBe(true);
  });

  it("嗅探只看有界头部：样本恒不超过 8KB，尾部脏字节不牵连判定", () => {
    const filler = (n: number, byte: number) => Buffer.alloc(n, byte);
    // 头部 8KB 全正常文本，NUL 只在深处出现（例如被 padding 过的尾部结构）
    const dirtyTail = Buffer.concat([Buffer.from("# 标题\n", "utf8"), filler(100_000, 0x20), filler(2_000, 0)]);
    expect(headSample(dirtyTail).length).toBe(8192);
    expect(detect("/a/big.md", dirtyTail).ok).toBe(true); // 判定规模与文档大小无关
    const dirtyHead = Buffer.concat([filler(4096, 0), Buffer.from("# 标题\n", "utf8")]);
    expect(detect("/a/bad.md", dirtyHead).ok).toBe(false);
  });

  it("只给路径时不嗅探（解析缓存命中路径不读文件，F6/裁定 2）", () => {
    expect(detect("/a/fake.md").ok).toBe(true);
    expect(detect("/a/fake.md", Buffer.from("%PDF-1.4\u0000\u0001", "binary")).ok).toBe(false);
  });
});

describe("拒读原因的路径印刷（2026-10-09 台账 P2尾巴③：一律过 displayPath）", () => {
  // 反斜杠形态输入：win32 下 resolve 保留反斜杠，正是「照抄回 JSON 静默蒸发」的案发形态
  it("扩展名拒读：路径是 displayPath 形态（win32 正斜杠、POSIX 原样）", () => {
    const r = detect("C:\\docs\\secret.env");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expectDisplayPath(r.reason, resolve("C:\\docs\\secret.env"));
  });

  it("二进制嗅探拒读：路径是 displayPath 形态", () => {
    const r = detect("C:\\docs\\fake.md", zipHead);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expectDisplayPath(r.reason, resolve("C:\\docs\\fake.md"));
  });
});
