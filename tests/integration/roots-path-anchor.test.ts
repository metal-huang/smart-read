/**
 * 裁定 29（2026-10-01）集成测试：相对路径锚定客户端 roots 项目根。
 * 矩阵：支持 roots——单根命中 / 多根唯一命中 / 多根歧义→响应包装列候选 / 零命中→响应包装列根列表 /
 * 绝对路径不触发 roots 查询 / list_changed 后重取；不支持 roots 或根列表为空——退回服务端 cwd 解析
 * 且 notices 必须声明解析结果（裁定 28 复核残留问题 A 的销项）。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Envelope, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { forwardSlash } from "../helpers/paths.js";

const TMP = fileURLToPath(new URL("../.tmp/r29/", import.meta.url));
const ROOT_A = join(TMP, "root-a");
const ROOT_B = join(TMP, "root-b");
/** cwd 回退分支的载体：相对进程 cwd（仓根）拼出来的相对路径 */
const CWD_REL = join("tests", ".tmp", "r29-cwd", "rel-doc.md");
const CWD_DOC = resolve(CWD_REL);

const DOC = "# 标题\n\n正文内容。\n";

function writeDocs(): void {
  mkdirSync(ROOT_A, { recursive: true });
  mkdirSync(ROOT_B, { recursive: true });
  writeFileSync(join(ROOT_A, "same.md"), DOC, "utf8");
  writeFileSync(join(ROOT_A, "only-a.md"), DOC, "utf8");
  writeFileSync(join(ROOT_B, "same.md"), DOC, "utf8");
  writeFileSync(join(ROOT_B, "only-b.md"), DOC, "utf8");
  mkdirSync(join(TMP, "..", "r29-cwd"), { recursive: true });
  writeFileSync(CWD_DOC, DOC, "utf8");
}

interface RootsClient {
  client: Client;
  /** roots/list 实际发出次数（验证懒加载与"绝对路径不查 roots"） */
  listCalls: () => number;
}

/** 声明 roots 能力的假客户端：handler 应答由 rootsProvider 现给，便于中途换根 */
async function setupWithRoots(rootsProvider: () => string[]): Promise<RootsClient> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client(
    { name: "roots-client", version: "0.0.1" },
    { capabilities: { roots: { listChanged: true } } },
  );
  let calls = 0;
  client.setRequestHandler(ListRootsRequestSchema, () => {
    calls++;
    return Promise.resolve({ roots: rootsProvider().map((p) => ({ uri: pathToFileURL(p).href })) });
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, listCalls: () => calls };
}

/** 不声明 roots 能力的普通客户端（现状行为对照组） */
async function setupWithoutRoots(): Promise<Client> {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "plain-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const outline = (client: Client, path: string) => call(client, "smart_read_outline", { path });
const metaPath = (e: Envelope): string => (e.payload as { file_meta: { path: string } }).file_meta.path;

beforeAll(writeDocs);
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  rmSync(join(TMP, "..", "r29-cwd"), { recursive: true, force: true });
});

describe("裁定 29：客户端支持 roots", () => {
  it("单根命中：相对路径锚到该根，不追加 cwd 声明", async () => {
    const { client } = await setupWithRoots(() => [ROOT_A]);
    const e = await outline(client, "only-a.md");
    expect(metaPath(e)).toBe(resolve(ROOT_A, "only-a.md"));
    expect((e.notices ?? []).some((n) => n.includes("server working directory"))).toBe(false);
  });

  it("多根唯一命中：只在 B 根下存在的文件锚到 B", async () => {
    const { client } = await setupWithRoots(() => [ROOT_A, ROOT_B]);
    const e = await outline(client, "only-b.md");
    expect(metaPath(e)).toBe(resolve(ROOT_B, "only-b.md"));
  });

  it("多根歧义：in-band 失败响应包装，列出候选绝对路径，要求改用绝对路径", async () => {
    const { client } = await setupWithRoots(() => [ROOT_A, ROOT_B]);
    const e = await outline(client, "same.md");
    expect(e.payload).toBeNull();
    expect(e.error).toContain("multiple project roots");
    // #17（2026-10-07）：响应包装文案印的路径过 displayPath 安全化——win32 下候选是正斜杠形，
    // 照抄回新请求是合法 JSON（反斜杠形会蒸发于 stdio 层）。POSIX 上两种写法全等，这条只在 win32 有牙
    expect(e.error).toContain(forwardSlash(resolve(ROOT_A, "same.md")));
    expect(e.error).toContain(forwardSlash(resolve(ROOT_B, "same.md")));
    expect(e.error).not.toContain("\\");
    expect(e.error).toContain("absolute path");
  });

  it("零命中：文件不存在响应包装，列出根列表", async () => {
    const { client } = await setupWithRoots(() => [ROOT_A, ROOT_B]);
    const e = await outline(client, "nope.md");
    expect(e.payload).toBeNull();
    expect(e.error).toContain("does not exist");
    expect(e.error).toContain(forwardSlash(ROOT_A));
    expect(e.error).toContain(forwardSlash(ROOT_B));
  });

  it("绝对路径不触发 roots 查询", async () => {
    const { client, listCalls } = await setupWithRoots(() => [ROOT_A]);
    const e = await outline(client, resolve(ROOT_A, "only-a.md"));
    expect(metaPath(e)).toBe(resolve(ROOT_A, "only-a.md"));
    expect(listCalls()).toBe(0);
  });

  it("根列表缓存：两次相对路径调用只发一次 roots/list；list_changed 后重取", async () => {
    let roots = [ROOT_A];
    const { client, listCalls } = await setupWithRoots(() => roots);
    expect(metaPath(await outline(client, "only-a.md"))).toBe(resolve(ROOT_A, "only-a.md"));
    expect(metaPath(await outline(client, "same.md"))).toBe(resolve(ROOT_A, "same.md"));
    expect(listCalls()).toBe(1);
    // 根列表换了：A 换成 B 后，only-a.md 应零命中、same.md 锚到 B
    roots = [ROOT_B];
    await client.sendRootsListChanged();
    expect(metaPath(await outline(client, "same.md"))).toBe(resolve(ROOT_B, "same.md"));
    expect(listCalls()).toBe(2);
    const miss = await outline(client, "only-a.md");
    expect(miss.payload).toBeNull();
    expect(miss.error).toContain(forwardSlash(ROOT_B));
  });

  it("根列表为空视同不支持：退回服务端 cwd 解析并在 notices 声明", async () => {
    const { client } = await setupWithRoots(() => []);
    const e = await outline(client, CWD_REL);
    expect(metaPath(e)).toBe(CWD_DOC);
    // #17：notice 印出的解析结果同样过 displayPath（win32 正斜杠形；POSIX 上两种写法全等）
    expect(
      (e.notices ?? []).some((n) =>
        n.includes(`Relative path resolved against the server working directory: ${forwardSlash(CWD_DOC)}`),
      ),
    ).toBe(true);
  });

  it("`..` 段逃出声明根：归一化后落到根外存在的文件照常读——roots 是便利锚点不是安全边界（2026-10-06 台账 P2-4 钉死）", async () => {
    const { client } = await setupWithRoots(() => [ROOT_A]);
    const e = await outline(client, "../root-b/only-b.md");
    expect(metaPath(e)).toBe(resolve(ROOT_B, "only-b.md"));
  });
});

describe("裁定 29：客户端不支持 roots", () => {
  it("相对路径按服务端 cwd 解析，notices 声明解析结果", async () => {
    const client = await setupWithoutRoots();
    const e = await outline(client, CWD_REL);
    expect(metaPath(e)).toBe(CWD_DOC);
    expect(
      (e.notices ?? []).some((n) =>
        n.includes(`Relative path resolved against the server working directory: ${forwardSlash(CWD_DOC)}`),
      ),
    ).toBe(true);
  });

  it("section/search 同样走 cwd 回退并声明", async () => {
    const client = await setupWithoutRoots();
    const sea = await call(client, "smart_read_search", { path: CWD_REL, query: "正文" });
    expect(sea.notices?.some((n) => n.includes("Relative path resolved against the server working directory:"))).toBe(
      true,
    );
    const sec = await call(client, "smart_read_section", {
      path: CWD_REL,
      section_line: 1,
      doc_version: sea.doc_version,
    });
    expect(sec.notices?.some((n) => n.includes("Relative path resolved against the server working directory:"))).toBe(
      true,
    );
  });

  it("绝对路径照旧，无 cwd 声明", async () => {
    const client = await setupWithoutRoots();
    const e = await outline(client, CWD_DOC);
    expect(metaPath(e)).toBe(CWD_DOC);
    expect((e.notices ?? []).some((n) => n.includes("server working directory"))).toBe(false);
  });
});
