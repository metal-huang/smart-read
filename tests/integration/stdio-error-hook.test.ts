/**
 * 反斜杠路径静默无响应回归（本地工程台账 2026-10-05 条，两点修复互补）：
 *
 * ① 止血（stdio 级，本文件主测）：hint 印的 Windows 路径经 JSON 解码后是单反斜杠，Agent 照抄回
 *    新请求就是非法 JSON 转义（\P、\.），SDK stdio 层 JSON.parse 抛 SyntaxError——该行已从 buffer
 *    消费、请求 id 未知，物理上回不了 error 响应。修复前错误就此蒸发（零响应、零日志）；修复后
 *    server.onerror 把错误打进 stderr 留证，进程不死、后续请求照常响应。只打日志，不改响应语义。
 * ② 治本：hint 里印的路径一律正斜杠（envelope.ts qPath），照抄回新请求是合法 JSON。
 */
import { describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import type { Envelope } from "../../src/types.js";
import { forwardSlash } from "../helpers/paths.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const STRUCTURED = fileURLToPath(new URL("../fixtures/structured-3-levels.md", import.meta.url));
/** 缺陷 2（2026-10-06）：子进程与 in-process 服务都要与开发者本人的 ~/.smartread 隔离 */
const TMP = fileURLToPath(new URL("../.tmp/stdio-hook/", import.meta.url));
const FAKE_HOME = join(TMP, "fake-home");
const ABSENT_CONFIG = join(TMP, "absent-config.json");

interface StdioSession {
  child: ChildProcess;
  stderr: () => string;
  /** 已按行切分的 stdout 里找某 id 的响应行，找不到返回 undefined */
  responseFor: (id: number) => string | undefined;
  sendRaw: (line: string) => void;
  send: (msg: object) => void;
  exited: () => boolean;
}

function spawnServer(): StdioSession {
  // 子进程跑的是生产入口（裸 createSmartReadServer()，会读家目录配置）：
  // HOME/USERPROFILE 指到临时假家目录，开发者本人开了遥测也写不到真家目录
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME },
  });
  let stdout = "";
  let stderr = "";
  let exited = false;
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
  child.on("exit", () => (exited = true));
  return {
    child,
    stderr: () => stderr,
    responseFor: (id) => stdout.split("\n").find((l) => l.includes(`"id":${id}`)),
    sendRaw: (line) => child.stdin.write(line + "\n"),
    send: (msg) => child.stdin.write(JSON.stringify(msg) + "\n"),
    exited: () => exited,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待（tsx 冷启动在全量套件并发下耗时飘，固定 sleep 会假红） */
async function waitFor(cond: () => boolean, timeoutMs = 30_000, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<boolean> => {
    if (cond()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
    return poll();
  };
  return poll();
}

describe("反斜杠静默无响应（本地工程台账 2026-10-05 条）", () => {
  it("stdio 级：非法 JSON 转义行（单反斜杠路径照抄）不再静默——stderr 留证、进程存活、后续请求有响应", async () => {
    const s = spawnServer();
    try {
      s.send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      expect(await waitFor(() => s.responseFor(1) !== undefined)).toBe(true);

      // 关键行：hint 解码后的单反斜杠路径被照抄回请求——\d \x 是非法 JSON 转义。
      // 手工拼串（不走 JSON.stringify，那会把转义做合法、测不到断点）。
      const badLine =
        '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"smart_read_outline","arguments":{"path":"D:\\docs\\x.md"}}}'.replace(
          /\\\\/g,
          "\\",
        );
      expect(() => {
        JSON.parse(badLine);
      }).toThrow(SyntaxError); // sanity：这行确实是非法 JSON
      s.sendRaw(badLine);
      expect(await waitFor(() => s.stderr().includes("SyntaxError"))).toBe(true);

      // 该请求物理上回不了响应（行已消费、id 未知）——但必须有 stderr 证据，不得静默
      expect(s.responseFor(2)).toBeUndefined();
      expect(s.exited()).toBe(false);
      expect(s.stderr()).toContain("[smart-read] Protocol error");

      // 进程没死：后续合法请求照常响应
      s.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
      expect(await waitFor(() => s.responseFor(3) !== undefined)).toBe(true);
    } finally {
      s.child.kill();
    }
  }, 60_000);

  // 治本两条只在 win32 有牙（2026-10-07 台账 P2 #18）：POSIX 上路径天然无反斜杠，forwardSlash 是
  // 恒等变换，断言退化为同语反复、抓不住回归。POSIX 侧的行为分支由 tests/unit/envelope.test.ts 的
  // displayPath 用例钉住；将来上跨平台 CI 要在 POSIX 端到端验这条，需构造文件名含反斜杠的 fixture
  // （POSIX 合法字符），届时再放开 runIf。
  const itWin32 = it.runIf(process.platform === "win32");

  itWin32("治本：hint 印正斜杠路径，path 值照抄回 JSON 合法；反斜杠路径调用本身正常出响应包装", async () => {
    await assertHintForwardSlash(STRUCTURED);
  });

  itWin32("中文文件名 + 反斜杠组合（原始事故现场形态）：hint 同样印正斜杠且照抄合法", async () => {
    // 原始复现现场就是中文文件名（结构审查_….md），\后接中文与 \P 同属非法转义类
    const cn = join(dirname(STRUCTURED), "..", ".tmp", "stdio-hook", "结构审查_反斜杠.md");
    mkdirSync(dirname(cn), { recursive: true });
    copyFileSync(STRUCTURED, cn);
    try {
      await assertHintForwardSlash(cn);
    } finally {
      rmSync(join(dirname(STRUCTURED), "..", ".tmp", "stdio-hook"), { recursive: true, force: true });
    }
  });

  it("统一入口 `smart-read serve` 与兼容入口 `dist/index.js` 正常启动 stdio MCP 服务，回带 instructions 与三工具，并拒绝多余参数", () => {
    const cliDist = join(ROOT, "dist", "cli.js");
    const indexDist = join(ROOT, "dist", "index.js");
    const env = { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME };
    const bad = spawnSync(process.execPath, [cliDist, "serve", "--bogus"], { encoding: "utf8", timeout: 15_000, env });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('"serve" takes no extra arguments');

    assertStdioHandshake([cliDist, "serve"], env);
    assertStdioHandshake([indexDist], env);
  }, 60_000);
});

interface StdioJsonRpcResponse {
  id?: number;
  result?: {
    serverInfo?: { name?: string };
    capabilities?: { tools?: Record<string, unknown> };
    instructions?: string;
    tools?: Array<{ name: string }>;
  };
}

function assertStdioHandshake(args: string[], env: NodeJS.ProcessEnv): void {
  const frames = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "serve-test", version: "0" } },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const ok = spawnSync(process.execPath, args, {
    input: frames.map((f) => JSON.stringify(f)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 30_000,
    env,
  });
  expect(ok.status, ok.stderr).toBe(0);
  const responses = ok.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as StdioJsonRpcResponse);
  const initResult = responses.find((r) => r.id === 1)?.result;
  const listResult = responses.find((r) => r.id === 2)?.result;
  expect(initResult).toBeDefined();
  expect(listResult).toBeDefined();
  expect(initResult!.serverInfo?.name).toBe("smart-read");
  expect(initResult!.capabilities?.tools).toBeDefined();
  expect(initResult!.instructions).toBeTruthy();
  expect(initResult!.instructions).toContain("smart_read_outline");
  expect(initResult!.instructions).toContain("smart_read_section");
  expect(initResult!.instructions).toContain("smart_read_search");
  expect(listResult!.tools?.map((t) => t.name).sort()).toEqual([
    "smart_read_outline",
    "smart_read_search",
    "smart_read_section",
  ]);
}

async function assertHintForwardSlash(docPath: string): Promise<void> {
  const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  // Windows 上 docPath 是反斜杠绝对路径：合法转义送入，业务链路与正斜杠等价，必须出正常响应包装
  // 教学样例默认不附（DESIGN 20261117）；本用例验证 hint 内 path 的正斜杠印刷，显式 include_hints=true
  const result = await client.callTool({
    name: "smart_read_outline",
    arguments: { path: docPath, include_hints: true },
  });
  const env = JSON.parse(
    (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text,
  ) as Envelope;
  expect(env.structure_level).toBe("full");

  const hints = env.next_actions_hint ?? [];
  expect(hints.length).toBeGreaterThan(0);
  for (const h of hints) {
    const m = h.match(/path="([^"]*)"/);
    expect(m, `hint 缺 path: ${h}`).toBeTruthy();
    expect(m![1]).toBe(forwardSlash(docPath));
    expect(m![1]).not.toContain("\\");
    // 照抄回新请求必须是合法 JSON（治本的核心性质）
    expect(() => {
      JSON.parse(`{"path":"${m![1]}"}`);
    }).not.toThrow();
  }
}
