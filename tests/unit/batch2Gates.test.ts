/**
 * 第二批加固门禁与跨面守卫测试：契约文档检查计划、重复率舍入一致、受控 ESLint 对账、
 * 严格 UTF-8 + AST disable 审计、mdast 断链与本机路径防泄。
 */
import { ESLint } from "eslint";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isContractDoc, normalizeDupPercentage, selectCheckPlanKind } from "../../gate/predicates.mjs";
import { auditDisableCommentsInBuffer, auditDisableCommentsInSource } from "../../gate/disable-audit.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TMP = fileURLToPath(new URL("../.tmp/batch2-gates/", import.meta.url));

beforeAll(() => mkdirSync(TMP, { recursive: true }));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const runDocLinks = (file: string) =>
  spawnSync(process.execPath, [join(ROOT, "gate/doc-links.mjs"), `--files=${file}`], {
    cwd: ROOT,
    encoding: "utf8",
  });

describe("isContractDoc 与 selectCheckPlanKind（契约文档改动不得静默跳过 parity）", () => {
  it("识别会命中 G16 快通道的双语参考手册与 README，并产出 docs+parity 计划", () => {
    expect(isContractDoc("docs/reference.md")).toBe(true);
    expect(isContractDoc("docs/reference.zh-CN.md")).toBe(true);
    expect(isContractDoc("README.md")).toBe(true);
    expect(isContractDoc("docs/README.zh-CN.md")).toBe(true);
    expect(selectCheckPlanKind(["docs/reference.md"], true)).toBe("docs+parity");
    expect(selectCheckPlanKind(["docs/README.zh-CN.md"], true)).toBe("docs+parity");
    expect(selectCheckPlanKind(["docs/design/x.md"], true)).toBe("docs");
    // skills/ 与源码默认直接走全量档位（含全量 TEST / parity）
    expect(selectCheckPlanKind(["skills/smart-read/SKILL.md"], true)).toBe("tier");
    expect(selectCheckPlanKind(["src/index.ts"], true)).toBe("tier");
    expect(selectCheckPlanKind(["docs/reference.md"], false)).toBe("tier");
  });

  it("不扩大到普通设计或实现文档", () => {
    expect(isContractDoc("docs/design/x.md")).toBe(false);
    expect(isContractDoc("docs/tech/impl/x.md")).toBe(false);
    expect(isContractDoc("AGENTS.md")).toBe(false);
  });
});

describe("G-01 重复率两位小数归一化（tighten → check 往返恒一致）", () => {
  it("对 0.140/0.145/0.155/0.175/0.185/0.205 等浮点边界往返不超限，非有限数抛错", () => {
    for (const raw of [0.14, 0.145, 0.155, 0.175, 0.185, 0.205, 0.1366493577]) {
      const tightened = normalizeDupPercentage(raw);
      const checked = normalizeDupPercentage(raw);
      expect(checked).toBeLessThanOrEqual(tightened);
      expect(checked).toBe(tightened);
    }
    expect(() => normalizeDupPercentage(Number.NaN)).toThrow();
    expect(() => normalizeDupPercentage(Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe("受控 ESLint 白名单扫描集合（任意未知本地工具目录自动排除 + 受控集合对账）", () => {
  it("自动排除任意未登记目录及产物目录，保留受控源码与门禁目录", async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const ignoredPaths = [
      ".mystery-agent/bad.ts",
      ".workbuddy/note.js",
      ".claude/hook.mjs",
      "tmp/experiment.ts",
      "tests/.tmp/gen.ts",
      "bench/corpus/doc.ts",
      "gate/.jscpd-out/report.js",
    ];
    const ignoredResults = await Promise.all(ignoredPaths.map((p) => eslint.isPathIgnored(p)));
    ignoredPaths.forEach((p, idx) => expect(ignoredResults[idx], `${p} 应被白名单自动排除`).toBe(true));

    const trackedPaths = [
      "src/index.ts",
      "tests/unit/batch2Gates.test.ts",
      "gate/check.mjs",
      "tools/csv.ts",
      "eslint.config.mjs",
      "esbuild.config.mjs",
    ];
    const trackedResults = await Promise.all(trackedPaths.map((p) => eslint.isPathIgnored(p)));
    trackedPaths.forEach((p, idx) => expect(trackedResults[idx], `${p} 必须仍在受控扫描集合内`).toBe(false));
  });

  it("Git 受控 JS/TS 文件与 ESLint 实际扫描集合的差集仅限显式登记的 vitest.config.ts", async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const trackedCode = execFileSync("git", ["-c", "core.quotePath=false", "ls-files"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter((f) => /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(f));
    const ignoredFlags = await Promise.all(trackedCode.map((f) => eslint.isPathIgnored(f)));
    const excluded = trackedCode.filter((_, i) => ignoredFlags[i]).sort();
    expect(excluded).toEqual(["vitest.config.ts"]);
  });
});

describe("AST 级 eslint-disable 审计（含多行块注释、严格 UTF-8 与字面量零误报）", () => {
  it("捕获单行与多行 blanket disable 及缺少理由的豁免", () => {
    const src = [
      "/*\n  eslint-disable\n*/",
      "// eslint-disable-next-line no-console",
      "/* eslint-disable @typescript-eslint/no-explicit-any */",
      "export const x = 1;",
    ].join("\n");
    const bad = auditDisableCommentsInSource(src, "gate/sample.mjs");
    expect(bad).toHaveLength(3);
    expect(bad[0].reason).toContain("blanket");
    expect(bad[1].reason).toContain("理由");
    expect(bad[2].reason).toContain("理由");
  });

  it("放行带规则名与理由的合规豁免，不误判字面量，并拦截非法 UTF-8 字节", () => {
    const src = [
      'const a = "/* eslint-disable */";',
      "const b = `// eslint-disable-next-line`;",
      "const c = /eslint-disable/;",
      "// 注释正文里提到 eslint-disable 语法但不以指令开头",
      "// eslint-disable-next-line no-console -- 调试输出说明",
      "/* eslint-disable @typescript-eslint/no-explicit-any -- 兼容动态输入 */",
      "export const ok = [a, b, c];",
    ].join("\n");
    expect(auditDisableCommentsInSource(src, "src/sample.ts")).toEqual([]);

    const badUtf8 = new Uint8Array([0x2f, 0x2f, 0x20, 0xff, 0xfe, 0x0a]);
    const utf8Err = auditDisableCommentsInBuffer(badUtf8, "src/corrupt.ts");
    expect(utf8Err).toHaveLength(1);
    expect(utf8Err[0].reason).toContain("非法 UTF-8");
  });
});

describe("doc-links mdast 断链解析与本机绝对路径防泄守卫", () => {
  it("行内代码、缩进代码块与外部协议/协议相对链接不误报，真实 mdast 图片断链必拦", { timeout: 20_000 }, () => {
    const okFile = join(TMP, "inline-code-ok.md");
    writeFileSync(
      okFile,
      [
        "行内代码 `[示例](../design/non-existent.md)` 放行。",
        "外部链接 [guide](//example.org/guide)、[ftp](ftp://example.org/spec.txt)、[web](https://example.org/backlog/index.html) 均放行。",
        "",
        "    [缩进代码块](../design/also-not-real.md)",
      ].join("\n"),
      "utf8",
    );
    const okRes = runDocLinks(okFile);
    expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0);

    const badImg = join(TMP, "broken-image.md");
    writeFileSync(badImg, "见图示 ![架构图](./missing-diagram.png)。\n", "utf8");
    const badRes = runDocLinks(badImg);
    expect(badRes.status).toBe(1);
    expect(badRes.stderr).toContain("本地相对断链");
    expect(badRes.stderr).toContain("missing-diagram.png");
  });

  it("高置信拦截本机绝对路径与 file:/// 本地 URI，统一放行含占位符的文档示例", { timeout: 20_000 }, () => {
    const okPlaceholders = join(TMP, "ok-placeholders.md");
    writeFileSync(
      okPlaceholders,
      [
        "示例：`D:/repo/docs/prd.md`",
        "协议：`file:///D:/...`",
        "协议占位：`file:///C:/Users/<user>/demo.md`",
        "配置：`C:\\Users\\<user>\\.smartread\\config.json`",
        "说明：`/home/alice/project/doc.md`",
      ].join("\n"),
      "utf8",
    );
    const okRes = runDocLinks(okPlaceholders);
    expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0);

    const leaks = [
      ["file-uri.md", "链接 [doc](file:///C:/Users/Administrator/secret.md)\n"],
      ["win-proj.md", "路径见 D:\\Proj\\github\\smart-read-markdown-mcp\\README.md\n"],
      ["win-users.md", "配置文件在 C:\\Users\\Administrator\\.gemini\\config.json\n"],
      ["mac-home.md", "本地路径 /Users/metal/work/doc.md\n"],
      ["mixed-win.md", "示例 C:\\Users\\<user>\\demo.md 与真实 C:\\Users\\Administrator\\real.md\n"],
      ["mixed-uri.md", "示例 file:///C:/Users/<user>/demo.md 与真实 file:///C:/Users/Administrator/real.md\n"],
    ];
    for (const [name, content] of leaks) {
      const f = join(TMP, name);
      writeFileSync(f, content, "utf8");
      const r = runDocLinks(f);
      expect(r.status, `${name} 应触发本机路径泄露拦截`).toBe(1);
      expect(r.stderr).toContain("本机绝对路径泄露");
    }

    // 本地 file:/// URI 指向 backlog/ 不被网络 URL 豁免掩盖
    const fileBacklog = join(TMP, "file-backlog.md");
    writeFileSync(fileBacklog, "链接 [草稿](file:///D:/repo/docs/backlog/secret.md)\n", "utf8");
    const rBacklog = runDocLinks(fileBacklog);
    expect(rBacklog.status).toBe(1);
    expect(rBacklog.stderr).toContain("本地待办目录");
  });
});

describe("发布流水线：单包隔离冒烟 + 原包发布 + 可信基线绑定（publish.yml）", () => {
  it("publish.yml 保留 check:pack 与 MCP Registry 步骤，绑定可信基线，并先跑 --verify-pack --print-tarball 再原包发布", () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/publish.yml"), "utf8").replace(/\r\n/g, "\n");
    expect(yml).toContain("fetch-depth: 0");
    expect(yml).toContain('git describe --tags --match "v*" --abbrev=0 HEAD^');
    expect(yml).toMatch(
      /- name: Run local gate suite\n\s+env:\n\s+SMART_READ_BASELINE_REF: \$\{\{ steps\.baseline\.outputs\.ref \}\}\n\s+run: pnpm run check\n/,
    );
    expect(yml).toContain("pnpm run check:pack");
    expect(yml).toContain("node gate/release.mjs --verify-pack --print-tarball");
    expect(yml).toContain("TARBALL: ${{ steps.pack.outputs.tarball }}");
    expect(yml).toContain('npm publish "$TARBALL"');
    expect(yml).toContain("./mcp-publisher publish server.json");
  });
});
