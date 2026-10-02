/**
 * 文档身份统一（2026-10-02 产品主人裁定：同一物理文件身份只有一个）集成测试。
 * 修复对象是 backlog B 条：doc_version/缓存键/漂移比对曾按路径字符串算，Windows 大小写变体
 * 让同一文件得两个编号——假漂移（没改报"被改过"，§2.4 明禁的谎话）与真漂移漏报（改了零提示）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { SessionManager } from "../../src/session/sessionManager.js";
import { identityKey } from "../../src/pathIdentity.js";

const TMP = fileURLToPath(new URL("../.tmp/docid/", import.meta.url));
const DOC_LOWER = join(TMP, "case-doc.md");
const DOC_UPPER = join(TMP, "CASE-DOC.MD");
const LINK = join(TMP, "alias-link.md");
const TARGET = join(TMP, "link-target.md");

const DOC_V1 = "# 标题\n\n第一版正文。\n";
const DOC_V2 = "# 标题\n\n第二版正文，长度刻意不同。\n";

/** Windows 建符号链接可能要权限：模块装载期试一次，失败则整条用例 skip（非支持环境不变红） */
function tryMakeSymlink(): boolean {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(TARGET, DOC_V1, "utf8");
  try {
    symlinkSync(TARGET, LINK);
    return true;
  } catch {
    return false;
  }
}
const SYMLINK_OK = tryMakeSymlink();

async function setup(manager: SessionManager) {
  const server = createSmartReadServer(manager);
  const client = new Client({ name: "docid-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const outline = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_outline", { path, ...extra });
const section = (client: Client, path: string, extra: Record<string, unknown> = {}) =>
  call(client, "smart_read_section", { path, line: 1, ...extra });

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC_LOWER, DOC_V1, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

/** 大小写变体只在大小写不敏感的文件系统上成立（Windows 主战场）；POSIX 上另一个拼法根本不存在 */
describe.runIf(process.platform === "win32")("大小写变体（win32）", () => {
  it("同一文件两个拼法 ⇒ 同一 doc_version、同一缓存条目", async () => {
    const manager = new SessionManager({ configPath: join(TMP, "absent-config.json") });
    const client = await setup(manager);
    const e1 = await outline(client, DOC_LOWER);
    const missesAfterFirst = manager.parseCache.snapshot().misses;
    const e2 = await outline(client, DOC_UPPER, { session_id: e1.session_id });
    expect(e2.doc_version).toBe(e1.doc_version);
    const stats = manager.parseCache.snapshot();
    expect(stats.misses).toBe(missesAfterFirst); // 第二跳直接命中缓存，没有为变体重解析
    expect(stats.hits).toBeGreaterThan(0);
  });

  it("镜像钉子①：文件没改 + 变体调用 ⇒ 不得出现「被改过」notice", async () => {
    const client = await setup(new SessionManager({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    // 拿上一跳的编号 + 变体拼法调 section：identity 统一后编号相同，不许报漂移
    const e2 = await section(client, DOC_UPPER, { session_id: e1.session_id, doc_version: e1.doc_version });
    expect(e2.doc_version).toBe(e1.doc_version);
    const lies = (e2.notices ?? []).filter((n) => n.includes("被改过") || n.includes("与当前版本"));
    expect(lies).toEqual([]);
  });

  it("镜像钉子②：文件真改 + 变体重开 ⇒ 「文件已被修改」notice 必须在", async () => {
    const client = await setup(new SessionManager({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    writeFileSync(DOC_LOWER, DOC_V2, "utf8"); // size 变 ⇒ 版本键必变（mtime 同刻度也兜得住）
    const e2 = await outline(client, DOC_UPPER, { session_id: e1.session_id });
    expect(e2.doc_version).not.toBe(e1.doc_version);
    expect(e2.notices ?? []).toContain("文件已被修改，结构已重新解析");
    // 恢复 V1，别影响同 describe 的其它用例
    writeFileSync(DOC_LOWER, DOC_V1, "utf8");
  });

  it("查无信封的文档清单：同一文件的变体只列一条", async () => {
    const client = await setup(new SessionManager({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    await outline(client, DOC_UPPER, { session_id: e1.session_id });
    const miss = await call(client, "smart_read_section", {
      path: DOC_LOWER,
      heading: "目录里不存在的一节",
      doc_version: e1.doc_version!,
      session_id: e1.session_id,
    });
    expect(miss.payload).not.toBeNull();
    const docs = (miss.payload as { documents: Array<{ path: string }> }).documents;
    expect(docs.filter((d) => identityKey(d.path) === identityKey(DOC_LOWER))).toHaveLength(1);
  });
});

describe.runIf(SYMLINK_OK)("符号链接别名（环境支持才跑，否则整条 skip）", () => {
  it("realpath 别名 ⇒ 同一 doc_version", async () => {
    const client = await setup(new SessionManager({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, TARGET);
    const e2 = await outline(client, LINK, { session_id: e1.session_id });
    expect(e2.doc_version).toBe(e1.doc_version);
    expect((e2.notices ?? []).filter((n) => n.includes("被改过"))).toEqual([]);
  });
});

describe("identityKey 纯函数", () => {
  it("`..` 与 `.` 段归一：同一份文件的不同拼法同键", () => {
    const viaDot = join(TMP, "sub", "..", "case-doc.md");
    expect(identityKey(viaDot)).toBe(identityKey(DOC_LOWER));
    expect(identityKey(viaDot)).toBe(identityKey(resolve(DOC_LOWER)));
  });
  it.runIf(process.platform === "win32")("win32：大小写与正反斜杠变体同键", () => {
    expect(identityKey(DOC_UPPER)).toBe(identityKey(DOC_LOWER));
    expect(identityKey(DOC_LOWER.replace(/\//g, "\\"))).toBe(identityKey(DOC_LOWER));
  });
  it.runIf(SYMLINK_OK)("符号链接与目标同键", () => {
    expect(identityKey(LINK)).toBe(identityKey(TARGET));
  });
});
