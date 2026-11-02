/**
 * 文档身份统一（2026-10-02 开发者裁定：同一物理文件身份只有一个）集成测试。
 * 修复对象是本地工程台账『B 条』：doc_version/缓存键/漂移比对曾按路径字符串算，Windows 大小写变体
 * 让同一文件得两个编号——假漂移（没改报"被改过"，§2.4 明禁的谎话）与真漂移漏报（改了零提示）。
 * 2026-10-02 裁定 31 会话层退役后，漂移信号唯一载体是 doc_version CAS 戳（裁定 30）：
 * 没改 ⇒ 变体拼法同戳；改了 ⇒ 戳变，旧戳下钻一律业务失败，原因落 error、措辞不归因。
 * 2026-10-06 复审修订（P0-1）：身份键材料从 realpath 规范化路径换成 stat 的 dev+ino
 * （每请求的 stat 本来就付，realpathSync 是纯增量开销），ino 报不出的卷退化回原形态——
 * 行为契约（变体同戳、改名同文件）不变，本文件用例全部照旧有效。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { identityFromStat, identityKey } from "../../src/pathIdentity.js";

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

async function setup(rt: Runtime) {
  const server = createSmartReadServer(rt);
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
const section = (client: Client, path: string, extra: Record<string, unknown>) =>
  call(client, "smart_read_section", { path, section_line: 1, ...extra });

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC_LOWER, DOC_V1, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

/** 大小写变体只在大小写不敏感的文件系统上成立（Windows 主战场）；POSIX 上另一个拼法根本不存在 */
describe.runIf(process.platform === "win32")("大小写变体（win32）", () => {
  it("同一文件两个拼法 ⇒ 同一 doc_version、同一缓存条目", async () => {
    const rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
    const client = await setup(rt);
    const e1 = await outline(client, DOC_LOWER);
    const missesAfterFirst = rt.parseCache.snapshot().misses;
    const e2 = await outline(client, DOC_UPPER);
    expect(e2.doc_version).toBe(e1.doc_version);
    const stats = rt.parseCache.snapshot();
    expect(stats.misses).toBe(missesAfterFirst); // 第二跳直接命中缓存，没有为变体重解析
    expect(stats.hits).toBeGreaterThan(0);
  });

  it("镜像钉子①：文件没改 + 变体调用 ⇒ 戳相同，不得出现「被改过 / 版本不符」notice", async () => {
    const client = await setup(new Runtime({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    // 拿上一跳的戳 + 变体拼法调 section：identity 统一后戳相同，不许报漂移
    const e2 = await section(client, DOC_UPPER, { doc_version: e1.doc_version });
    expect(e2.doc_version).toBe(e1.doc_version);
    const lies = (e2.notices ?? []).filter((n) => n.includes("file was modified") || n.includes("current version"));
    expect(lies).toEqual([]);
  });

  it("镜像钉子②：文件真改 + 变体重开 ⇒ 戳必须变；旧戳下钻一律失败、不归因（裁定 32 §7）", async () => {
    const client = await setup(new Runtime({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    writeFileSync(DOC_LOWER, DOC_V2, "utf8"); // size 变 ⇒ 版本材料必变（mtime 同刻度也兜得住）
    const e2 = await outline(client, DOC_UPPER);
    expect(e2.doc_version).not.toBe(e1.doc_version);
    // §7 起戳不符不再软照读：一律失败，措辞仍不归因（两种可能都摆上），且不许下"文件版本没变"的断言
    const stale = await section(client, DOC_UPPER, { doc_version: e1.doc_version });
    expect(stale.payload).toBeNull();
    expect(stale.error).toContain("doc_version does not match the current version");
    expect(stale.error).toContain("may belong to another document");
    expect(stale.error).not.toContain("file version is unchanged");
    expect(stale.structure_level).toBe("full"); // 文档已读 ⇒ 档位照实
    // 恢复 V1，别影响同 describe 的其它用例
    writeFileSync(DOC_LOWER, DOC_V1, "utf8");
  });

  it("查无响应包装：变体路径同样给可抄坐标（裁定 31 后不再回带文档清单）", async () => {
    const client = await setup(new Runtime({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    const miss = await call(client, "smart_read_section", {
      path: DOC_UPPER,
      heading: "目录里不存在的一节",
      doc_version: e1.doc_version!,
    });
    expect(miss.structure_level).toBe("full"); // 查无（文档已读、结构完好）⇒ 裁定 32 §3.1 第 1 项：档位照实为 full，不再谎报 none
    expect(miss.error).toContain("Copyable coordinates");
    expect(miss.doc_version).toBe(e1.doc_version);
  });
});

/** POSIX 反向断言（2026-10-10）：大小写敏感文件系统上两个拼法是两个真实文件，身份必须分开——
 * 内容刻意写成相同，doc_version 之别全靠身份键（docKey 在哈希材料里），是最严的区分度检验。 */
describe.runIf(process.platform !== "win32")("大小写敏感文件系统（POSIX）：变体拼法是两个文件", () => {
  beforeAll(() => writeFileSync(DOC_UPPER, DOC_V1, "utf8")); // POSIX 上与 case-doc.md 共存，互不覆盖

  it("两个真实文件 ⇒ 两个 doc_version、缓存两份（同内容仍不同戳）", async () => {
    const rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
    const client = await setup(rt);
    const e1 = await outline(client, DOC_LOWER);
    const missesAfterFirst = rt.parseCache.snapshot().misses;
    const e2 = await outline(client, DOC_UPPER);
    expect(e2.doc_version).not.toBe(e1.doc_version);
    expect(rt.parseCache.snapshot().misses).toBe(missesAfterFirst + 1); // 两个身份各占一份，不为对方复用
  });

  it("A 的戳打 B ⇒ 版本不符失败（裁定 32 §7），两文件互不冒充", async () => {
    const client = await setup(new Runtime({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, DOC_LOWER);
    const cross = await section(client, DOC_UPPER, { doc_version: e1.doc_version });
    expect(cross.payload).toBeNull();
    expect(cross.error).toContain("doc_version does not match the current version");
  });
});

describe.runIf(SYMLINK_OK)("符号链接别名（环境支持才跑，否则整条 skip）", () => {
  it("realpath 别名 ⇒ 同一 doc_version", async () => {
    const client = await setup(new Runtime({ configPath: join(TMP, "absent-config.json") }));
    const e1 = await outline(client, TARGET);
    const e2 = await outline(client, LINK);
    expect(e2.doc_version).toBe(e1.doc_version);
    expect((e2.notices ?? []).filter((n) => n.includes("file was modified"))).toEqual([]);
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
  it.runIf(process.platform !== "win32")("POSIX：大小写敏感，两个拼法是两个键（matchKey 不折叠）", () => {
    expect(identityKey(DOC_UPPER)).not.toBe(identityKey(DOC_LOWER));
  });
  it.runIf(SYMLINK_OK)("符号链接与目标同键", () => {
    expect(identityKey(LINK)).toBe(identityKey(TARGET));
  });
});

describe("identityFromStat（2026-10-06 复审修订：热路径身份走 stat dev+ino，零增量系统调用）", () => {
  const statOf = (p: string) => statSync(p, { bigint: true });
  it("同一文件的两个拼法 ⇒ 同一身份键（ino 路径）", () => {
    expect(identityFromStat(DOC_LOWER, statOf(DOC_LOWER))).toBe(identityFromStat(DOC_LOWER, statOf(DOC_LOWER)));
  });
  it.runIf(process.platform === "win32")("win32 大小写变体同键（同一文件同一 ino）", () => {
    expect(identityFromStat(DOC_UPPER, statOf(DOC_UPPER))).toBe(identityFromStat(DOC_LOWER, statOf(DOC_LOWER)));
  });
  it.runIf(process.platform !== "win32")("POSIX：大小写不同的两个真实文件不同 ino ⇒ 两键（主档）", () => {
    writeFileSync(DOC_UPPER, DOC_V1, "utf8"); // 幂等确保存在（与 POSIX 集成 describe 的 beforeAll 相互独立）
    expect(identityFromStat(DOC_UPPER, statOf(DOC_UPPER))).not.toBe(identityFromStat(DOC_LOWER, statOf(DOC_LOWER)));
  });
  it.runIf(SYMLINK_OK)("符号链接 stat 跟随到目标 ⇒ 与目标同键", () => {
    expect(identityFromStat(LINK, statOf(LINK))).toBe(identityFromStat(TARGET, statOf(TARGET)));
  });
  it("ino 为 0 的卷退化回 identityKey（宁可慢，不可错）", () => {
    const fake = { dev: 0n, ino: 0n };
    expect(identityFromStat(DOC_LOWER, fake)).toBe(identityKey(DOC_LOWER));
  });
});
