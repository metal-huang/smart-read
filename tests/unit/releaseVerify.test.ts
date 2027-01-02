/**
 * 发布验证辅助函数（gate/release-lib.mjs）正反单元测试：
 * 覆盖 Codex 复审 R-01/P2-01（跨平台 npm 调用与含空格参数）、
 * R-02/P1-01（MCP 三工具严格 error 存在性与 12 位 doc_version 跨轮一致性）、
 * R-04/P2-02（准备失败/清理失败时的独立回收与主异常保留）。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  RELEASE_TOOL_NAMES,
  resolveNpmInvocation,
  runVerifyPackLifecycle,
  verifyMcpInitAndOutline,
  verifyMcpSectionAndSearch,
} from "../../gate/release-lib.mjs";

const line = (obj: unknown) => JSON.stringify(obj);
const VALID_STAMP = "abcdef123456";
const OTHER_STAMP = "123456abcdef";

describe("R-01 / P2-01 跨平台 npm 调用解析（执行文件与参数数组分离、含空格安全）", () => {
  it("Ubuntu 无 npm-cli.js 时回退为 file=npm、args 分离且 shell=false（绝不拼成单串）", () => {
    const inv = resolveNpmInvocation(["pack", "--json"], {
      platform: "linux",
      execPath: "/usr/bin/node",
      env: {},
      fileExists: () => false,
    });
    expect(inv).toEqual({ file: "npm", args: ["pack", "--json"], shell: false });
  });

  it("Windows 与 Linux 存在 npm-cli.js（含从 PATH 定位）时统一用 node 直跑且 shell=false", () => {
    const linuxCli = "/usr/lib/node_modules/npm/bin/npm-cli.js";
    const invLinux = resolveNpmInvocation(["pack", "--json"], {
      platform: "linux",
      execPath: "/usr/bin/node",
      env: {},
      fileExists: (p) => p.replace(/\\/g, "/") === linuxCli,
    });
    expect(invLinux.file).toBe("/usr/bin/node");
    expect(invLinux.shell).toBe(false);
    expect(invLinux.args.slice(1)).toEqual(["pack", "--json"]);

    const pathNpm = "C:/tools/node/node_modules/npm/bin/npm-cli.js";
    const invFromPath = resolveNpmInvocation(["install", "--prefix", "D:\\My Dir\\smoke", "a.tgz"], {
      platform: "win32",
      execPath: "D:\\custom\\node.exe",
      env: { PATH: "C:\\tools\\node" },
      fileExists: (p) => p.replace(/\\/g, "/") === pathNpm,
    });
    expect(invFromPath.file).toBe("D:\\custom\\node.exe");
    expect(invFromPath.shell).toBe(false);
    expect(invFromPath.args[3]).toBe("D:\\My Dir\\smoke");
  });

  it("Windows 无 npm-cli.js 回退时对含空格路径参数加引号，且 shell:false 真实传递含空格单参不拆分", () => {
    const invWinFallback = resolveNpmInvocation(["install", "--prefix", "D:\\My Dir\\smoke", "a.tgz"], {
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: {},
      fileExists: () => false,
    });
    expect(invWinFallback).toEqual({
      file: "npm.cmd",
      args: ["install", "--prefix", '"D:\\My Dir\\smoke"', "a.tgz"],
      shell: true,
    });

    // 真实子进程对照：主路径 shell:false 传递含空格路径保持完整单参数
    const spaced = "D:\\My Work Dir\\smart read\\pkg.tgz";
    const r = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", spaced],
      {
        encoding: "utf8",
        shell: false,
      },
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([spaced]);
  });
});

describe("R-02 / P1-01 MCP 三工具严格契约（error 存在性、12 位版本戳与跨轮一致、正文/结果断言）", () => {
  const initOk = line({
    jsonrpc: "2.0",
    id: 1,
    result: { serverInfo: { name: "smart-read" }, protocolVersion: "2024-11-05" },
  });
  const listOk = line({ jsonrpc: "2.0", id: 2, result: { tools: RELEASE_TOOL_NAMES.map((name) => ({ name })) } });
  const wrap = (id: number, env: Record<string, unknown>) =>
    line({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(env) }] } });

  const validSec = wrap(2, { doc_version: VALID_STAMP, payload: { content: "# 架构总览\n三层架构与整体数据流" } });
  const validSearch = wrap(3, {
    doc_version: VALID_STAMP,
    payload: { shown_hits: 2, results: "[L11] 网关层负责路由" },
  });

  it("正常三工具响应均带合法 12 位版本戳且跨轮一致，正文与搜索结果俱全 ⇒ 通过", () => {
    const outlineOk = wrap(3, {
      doc_version: VALID_STAMP,
      payload: { structure: { outline: "# 架构总览 {1-10 1 100}" } },
    });
    const r1 = verifyMcpInitAndOutline([initOk, listOk, outlineOk].join("\n"), "# 架构总览");
    expect(r1.docVersion).toBe(VALID_STAMP);

    const r2 = verifyMcpSectionAndSearch(
      [initOk, validSec, validSearch].join("\n"),
      r1.docVersion,
      "三层架构与整体数据流",
      "网关",
    );
    expect(r2.shownHits).toBe(2);
  });

  it("error 字段存在（含非空、空串、null）一律按 in-band 业务失败判红", () => {
    for (const errVal of ["File not found", "", null]) {
      const outlineErr = wrap(3, {
        error: errVal,
        payload: { structure: { outline: "# 架构总览" } },
        doc_version: VALID_STAMP,
      });
      expect(() => verifyMcpInitAndOutline([initOk, listOk, outlineErr].join("\n"), "# 架构总览")).toThrow(
        /in-band 业务失败/,
      );
    }
  });

  it("畸形版本戳、哨兵 unverified 与跨轮版本漂移全部判红", () => {
    for (const badStamp of ["abc", "unverified", "ABCDEF123456", ""]) {
      const badOutline = wrap(3, { doc_version: badStamp, payload: { structure: { outline: "# 架构总览" } } });
      expect(() => verifyMcpInitAndOutline([initOk, listOk, badOutline].join("\n"), "# 架构总览")).toThrow(
        /12 位十六进制/,
      );
    }

    const driftSec = wrap(2, { doc_version: OTHER_STAMP, payload: { content: "# 架构总览\n三层架构与整体数据流" } });
    expect(() =>
      verifyMcpSectionAndSearch(
        [initOk, driftSec, validSearch].join("\n"),
        VALID_STAMP,
        "三层架构与整体数据流",
        "网关",
      ),
    ).toThrow(/doc_version 漂移/);

    const driftSearch = wrap(3, {
      doc_version: OTHER_STAMP,
      payload: { shown_hits: 1, results: "[L11] 网关层负责路由" },
    });
    expect(() =>
      verifyMcpSectionAndSearch(
        [initOk, validSec, driftSearch].join("\n"),
        VALID_STAMP,
        "三层架构与整体数据流",
        "网关",
      ),
    ).toThrow(/doc_version 漂移/);
  });

  it("section 仅有标题无正文、或 search 有 shown_hits 但缺 results 均判红", () => {
    const headingOnlySec = wrap(2, { doc_version: VALID_STAMP, payload: { content: "# 架构总览" } });
    expect(() =>
      verifyMcpSectionAndSearch(
        [initOk, headingOnlySec, validSearch].join("\n"),
        VALID_STAMP,
        "三层架构与整体数据流",
        "网关",
      ),
    ).toThrow(/正文缺少预期片段/);

    const emptyResultsSearch = wrap(3, { doc_version: VALID_STAMP, payload: { shown_hits: 2, results: "" } });
    expect(() =>
      verifyMcpSectionAndSearch(
        [initOk, validSec, emptyResultsSearch].join("\n"),
        VALID_STAMP,
        "三层架构与整体数据流",
        "网关",
      ),
    ).toThrow(/结果文本缺少预期片段/);
  });
});

describe("R-04 / P2-02 单包隔离验证资源生命周期（准备失败、清理失败与主异常保留）", () => {
  const runCase = (opts: { failAt?: string | null; printTarball?: boolean; failRemoveDir?: boolean } = {}) => {
    const { failAt = null, printTarball = false, failRemoveDir = false } = opts;
    const removedDirs: string[] = [];
    const removedFiles: string[] = [];
    const failIf = (stage: string) => {
      if (failAt === stage) throw new Error(`boom:${stage}`);
    };
    let caught: Error | null = null;
    try {
      runVerifyPackLifecycle({
        pack: () => ({ filename: "smart-read-1.0.8.tgz", size: 1024, files: [] }),
        tarballPath: (f) => `/repo/${f}`,
        isoRoot: "/parent/.smoke",
        printTarball,
        verifyManifest: () => failIf("manifest"),
        prepareIsoDir: () => failIf("prepare"),
        installIsolated: () => {
          failIf("install");
          return "/parent/.smoke/node_modules/smart-read";
        },
        verifyInstalledArtifacts: () => failIf("artifacts"),
        verifyIsolationBoundary: () => failIf("isolation"),
        smokeCli: () => failIf("cli"),
        smokeMcp: () => failIf("mcp"),
        removeDir: (d) => {
          removedDirs.push(d);
          if (failRemoveDir) throw new Error("rmdir:EBUSY");
        },
        removeFile: (f) => removedFiles.push(f),
      });
    } catch (err) {
      caught = err as Error;
    }
    return { caught, removedDirs, removedFiles };
  };

  it("正常通过时：无 --print-tarball 清目录和 tarball；带 --print-tarball 清目录并保留 tarball", () => {
    const plain = runCase({ printTarball: false });
    expect(plain.caught).toBeNull();
    expect(plain.removedDirs).toEqual(["/parent/.smoke"]);
    expect(plain.removedFiles).toEqual(["/repo/smart-read-1.0.8.tgz"]);

    const keep = runCase({ printTarball: true });
    expect(keep.caught).toBeNull();
    expect(keep.removedDirs).toEqual(["/parent/.smoke"]);
    expect(keep.removedFiles).toEqual([]);
  });

  it("manifest / prepare / install / isolation / cli / mcp 任一阶段失败均按责回收", () => {
    const manifestFail = runCase({ failAt: "manifest", printTarball: true });
    expect(manifestFail.caught?.message).toBe("boom:manifest");
    expect(manifestFail.removedDirs).toEqual([]);
    expect(manifestFail.removedFiles).toEqual(["/repo/smart-read-1.0.8.tgz"]);

    for (const stage of ["prepare", "install", "artifacts", "isolation", "cli", "mcp"]) {
      const res = runCase({ failAt: stage, printTarball: true });
      expect(res.caught?.message).toBe(`boom:${stage}`);
      expect(res.removedDirs, `${stage} 失败未清理隔离目录`).toEqual(["/parent/.smoke"]);
      expect(res.removedFiles, `${stage} 失败未清理 tarball`).toEqual(["/repo/smart-read-1.0.8.tgz"]);
    }
  });

  it("removeDir 抛错不阻断 tarball 清理（含 --print-tarball 模式），且双错时保留主异常", () => {
    const onlyCleanup = runCase({ failRemoveDir: true, printTarball: false });
    expect(onlyCleanup.removedDirs).toEqual(["/parent/.smoke"]);
    expect(onlyCleanup.removedFiles).toEqual(["/repo/smart-read-1.0.8.tgz"]);
    expect(onlyCleanup.caught?.message).toContain("rmdir:EBUSY");

    const cleanupFailWithPrint = runCase({ failRemoveDir: true, printTarball: true });
    expect(cleanupFailWithPrint.removedDirs).toEqual(["/parent/.smoke"]);
    expect(cleanupFailWithPrint.removedFiles).toEqual(["/repo/smart-read-1.0.8.tgz"]);
    expect(cleanupFailWithPrint.caught?.message).toContain("rmdir:EBUSY");

    const bothFail = runCase({ failAt: "mcp", failRemoveDir: true, printTarball: true });
    expect(bothFail.removedDirs).toEqual(["/parent/.smoke"]);
    expect(bothFail.removedFiles).toEqual(["/repo/smart-read-1.0.8.tgz"]);
    expect(bothFail.caught?.message).toContain("boom:mcp");
    expect(bothFail.caught?.message).toContain("rmdir:EBUSY");
  });
});
