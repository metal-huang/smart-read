/**
 * 响应包装印刷层与类型守卫单测（2026-10-07 台账 P2 #2/#16；2026-12-12 Class 3 升类型与单出口）：
 * - displayPath 的平台闸：win32 反斜杠转正斜杠；POSIX 原样印。
 * - 必带戳的 hint 构造器（unfoldHint / outlineFromLineHint / sectionHint 等）类型层强制必填 docVersion，
 *   漏传在 typecheck 期直接编译失败，不再可能造出照抄即 -32602 的废提示。
 * - EnvelopeInput 判别联合：业务失败响应禁止塞正文 payload。
 * - 单出口回归：handleOutline 续读戳不符且走 cwd 回退时，anchorNotice 不再丢失。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildEnvelope, outlineFromLineHint, sectionHint, unfoldHint, type EnvelopeInput } from "../../src/envelope.js";
import { displayPath } from "../../src/util/path/displayPath.js";
import { handleOutline } from "../../src/router.js";
import type { PathAnchor } from "../../src/roots.js";
import { Runtime } from "../../src/runtime.js";

describe("displayPath（路径印刷安全化，仅 win32 转换）", () => {
  it("win32：反斜杠一律转正斜杠", () => {
    expect(displayPath("D:\\docs\\x.md", "win32")).toBe("D:/docs/x.md");
  });
  it("POSIX：反斜杠是合法文件名字符，原样印——`a\\b.md` 不得错印成 `a/b.md`", () => {
    expect(displayPath("/tmp/a\\b.md", "linux")).toBe("/tmp/a\\b.md");
    expect(displayPath("/tmp/a\\b.md", "darwin")).toBe("/tmp/a\\b.md");
  });
  it("缺省 platform 取 process.platform", () => {
    expect(displayPath("x\\y.md")).toBe(process.platform === "win32" ? "x/y.md" : "x\\y.md");
  });
});

describe("必带 doc_version 的 hint 与 EnvelopeInput 类型守卫", () => {
  it("section 与 outline_from_line 两条指示都带 doc_version（漏戳编译不过）", () => {
    const hint = unfoldHint("D:\\x.md", "v123");
    expect(hint).toContain('outline_from_line=<next_window_first_start_line>, doc_version="v123"');
    expect(hint.match(/doc_version=/g)).toHaveLength(2);
    expect(outlineFromLineHint("D:\\x.md", 10, "v123")).toContain('doc_version="v123"');
    expect(sectionHint("D:\\x.md", [1, 5], 0, "v123")).toContain('doc_version="v123"');
  });

  it("负向编译证明：漏传 docVersion 或给失败响应塞正文 payload 均无法通过 typecheck", () => {
    // @ts-expect-error -- unfoldHint 必填 docVersion，漏传必须编译失败
    const badUnfold = () => unfoldHint("/tmp/x.md");
    // @ts-expect-error -- outlineFromLineHint 必填 docVersion，漏传必须编译失败
    const badOutline = () => outlineFromLineHint("/tmp/x.md", 1);
    // @ts-expect-error -- sectionHint 必填 docVersion，漏传必须编译失败
    const badSection = () => sectionHint("/tmp/x.md", [1, 2], 0);
    const badFailure: EnvelopeInput = {
      tool: "smart_read_section",
      structureLevel: "full",
      error: "boom",
      // @ts-expect-error -- 业务失败响应只允许 payload: null 或 { requested }，不得塞正文对象
      payload: { content: "should-not-compile" },
    };
    // @ts-expect-error -- 成功响应必带 docVersion，漏传必须编译失败
    const badSuccess: EnvelopeInput = {
      tool: "smart_read_outline",
      structureLevel: "full",
      payload: { ok: true },
    };
    expect(typeof badUnfold).toBe("function");
    expect(typeof badOutline).toBe("function");
    expect(typeof badSection).toBe("function");
    expect(buildEnvelope(badFailure).error).toBe("boom");
    expect(buildEnvelope(badSuccess).structure_level).toBe("full");
  });
});

describe("withLoadedDoc 单出口回归：早退失败分支不丢 anchorNotice", () => {
  it("handleOutline 续读传旧 doc_version 且走 cwd 回退时仍保留 cwd 锚定说明", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smart-read-outline-notice-"));
    try {
      const docPath = join(dir, "sample.md");
      writeFileSync(docPath, "# A\n\nhello\n\n## B\n\nworld\n", "utf8");
      const rt = new Runtime({ configPath: join(dir, "absent.json") });
      const anchorNotice = `Relative path "${basename(docPath)}" resolved against server cwd to ${displayPath(docPath)}`;
      const anchor: PathAnchor = {
        resolvePath: () => Promise.resolve({ ok: true, absPath: docPath, notice: anchorNotice }),
      };
      const res = await handleOutline(
        { path: basename(docPath), outline_from_line: 1, doc_version: "stale-stamp" },
        rt,
        anchor,
      );
      expect(res.error).toContain("doc_version does not match");
      expect(res.notices).toContain(anchorNotice);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("相对路径经 cwd 回退解析后文件不存在（loadDocByPath 失败），仍保留 cwd 锚定说明", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smart-read-missing-notice-"));
    try {
      const missingPath = join(dir, "does-not-exist.md");
      const rt = new Runtime({ configPath: join(dir, "absent.json") });
      const anchorNotice = `Relative path "does-not-exist.md" resolved against server cwd to ${displayPath(missingPath)}`;
      const anchor: PathAnchor = {
        resolvePath: () => Promise.resolve({ ok: true, absPath: missingPath, notice: anchorNotice }),
      };
      const res = await handleOutline({ path: "does-not-exist.md" }, rt, anchor);
      expect(res.error).toBeTruthy();
      expect(res.notices).toContain(anchorNotice);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
