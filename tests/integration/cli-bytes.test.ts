/**
 * 省 token 实测（DESIGN 20261114_配套CLI与MCP能力对齐 验收 9）：
 * 同一文件同一动作，CLI 的 stdout 字节数必须小于对应 MCP 响应的 `payload_bytes`。
 *
 * 对照口径（IMPL 必须写清，验收 9 明确要求）：**对照 `payload_bytes`，不是整份响应**。
 * `payload_bytes` 是 MCP 响应里"payload JSON 的 UTF-8 字节数"（2026-11-12 由顶层 size_bytes 改名），
 * 不含 structure_level / doc_version / next_actions_hint / notices 这些信封字段——那是更保守的基线，
 * CLI 必然更小，用它对照就失去了证明力。
 *
 * 本文件是**可执行断言**而非一次性测量脚本：数字会随文档与阈值漂移，写死进文档就腐了。
 */
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleOutline, handleSearch, handleSection } from "../../src/router.js";
import { Runtime } from "../../src/runtime.js";
import { UNVERIFIED_DOC_VERSION, type Envelope } from "../../src/types.js";
import { composeOutput } from "../../src/cli/render.js";
import { runCliProcess, TMP } from "../helpers/cli.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = join(FIXTURES, "structured-3-levels.md");
const ABSENT_CONFIG = join(TMP, "absent-config.json");

const rt = () => new Runtime({ configPath: ABSENT_CONFIG });

/** payload_bytes 是 MCP 响应的字段，这里直接读，不重算（重算就成了自己证明自己） */
const payloadBytes = (envelope: Envelope): number => envelope.payload_bytes;

const stdoutBytes = (text: string): number => Buffer.byteLength(text, "utf8");

describe("验收 9：CLI stdout 字节数小于 MCP 的 payload_bytes", () => {
  it("outline", async () => {
    const cli = await runCliProcess([STRUCTURED]);
    const envelope = await handleOutline({ path: STRUCTURED }, rt());
    expect(cli.code).toBe(0);
    expect(stdoutBytes(cli.stdout)).toBeLessThan(payloadBytes(envelope));
  });

  it("section", async () => {
    const cli = await runCliProcess([STRUCTURED, "服务划分"]);
    const envelope = await handleSection(
      { path: STRUCTURED, heading: "服务划分", doc_version: UNVERIFIED_DOC_VERSION },
      rt(),
    );
    expect(cli.code).toBe(0);
    expect(stdoutBytes(cli.stdout)).toBeLessThan(payloadBytes(envelope));
  });

  it("search", async () => {
    const cli = await runCliProcess([STRUCTURED, "--search", "网关"]);
    const envelope = await handleSearch({ path: STRUCTURED, query: "网关" }, rt());
    expect(cli.code).toBe(0);
    expect(stdoutBytes(cli.stdout)).toBeLessThan(payloadBytes(envelope));
  });

  it("CLI stdout 与 composeOutput(payload 文本) 同字节数——中间没有额外加工", async () => {
    const cli = await runCliProcess([STRUCTURED]);
    const envelope = await handleOutline({ path: STRUCTURED }, rt());
    const structure = (envelope.payload as { structure: { outline: string } }).structure;
    expect(stdoutBytes(cli.stdout)).toBe(stdoutBytes(composeOutput(structure.outline)));
  });

  it("CLI stdout = payload 文本字节 + 1（那个末尾换行），两者都不含信封", async () => {
    const cli = await runCliProcess([STRUCTURED, "服务划分"]);
    const envelope = await handleSection(
      { path: STRUCTURED, heading: "服务划分", doc_version: UNVERIFIED_DOC_VERSION },
      rt(),
    );
    const content = (envelope.payload as { content: string }).content;
    const contentBytes = Buffer.byteLength(content, "utf8");
    const cliLen = stdoutBytes(cli.stdout);
    // content 自带尾换行时 CLI 不再叠加，故差值只可能是 0 或 1
    expect(cliLen - contentBytes).toBeGreaterThanOrEqual(0);
    expect(cliLen - contentBytes).toBeLessThanOrEqual(1);
    expect(cli.stdout.endsWith("\n")).toBe(true);
  });
});
