/**
 * CLI ↔ MCP 能力对齐漂移守卫（DESIGN 20261114_配套CLI与MCP能力对齐 §十，2026-11-18 追加）。
 *
 * 立项目的：MCP 侧一旦新增入参而 CLI 没跟上，这里必须变红——而不是等用户敲了 `--foo` 才发现
 * "CLI 不认识这个旗标"。对齐口径（DESIGN §一/§三）：CLI 参数与 MCP 入参一致，能复用直接复用。
 *
 * 做法分两步，正好覆盖两种漂移方向：
 * ① 用 InMemoryTransport 起真实 server，调 `tools/list` 拿三工具 `inputSchema.properties` 键集；
 *    逐个断言每个 property 在 `PARAM_TO_CLI` 里都有 CLI 形态映射。**MCP 加参未加映射 ⇒ 红。**
 * ② 对每个非位置旗标，用 CLI 解析器 `parseArgs` 跑一条最小命令行，必须解析通过。
 *    **映射写了但 CLI 真没实现该旗标 ⇒ 红**（parseArgs 报 unknown option / 归属错误）。
 *
 * 为什么用 `tools/list` 而不是直接读 `src/server.ts` 的 `TOOLS`：`tools/list` 是 wire 上真正
 * 暴露给客户端的参数面，是 CLI 要对齐的那一份；直接 import 常量会把"注册逻辑改了但 TOOLS 没改"
 * 这类漂移漏掉。走协议才是从外部看到的契约。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { parseArgs } from "../../src/cli/args.js";
import { CLI_PARAM_SPECS } from "../../src/cli/paramSpec.js";

/** 用例临时根：独占子目录，绝不与其它套件的 .tmp 互相清理 */
const TMP = fileURLToPath(new URL("../.tmp/cli-parity/", import.meta.url));
/** 不存在的配置文件：server 不读开发者本人的 ~/.smartread/config.json */
const ABSENT_CONFIG = join(TMP, "absent-config.json");

/** 位置参数槽的标记：不是旗标，parseArgs 不靠它识别，由命令行里的位置槽承载 */
const POSITIONAL = "<positional>";

interface CliForm {
  /** CLI 形态：位置参数槽（POSITIONAL），或一个长旗标 `--flag` */
  token: string;
  /**
   * 非位置旗标的最小可解析 argv。`parseArgs` 必须返回 ok——返回 not-ok 就说明 CLI 不认识它。
   * 位置参数不需要（path / heading 由位置槽承载，下面所有 sample 都带 "a.md"）。
   */
  sample?: string[];
}

/**
 * 显式声明仅面向 MCP 的入参（CLI 不提供对应旗标）：
 * CLI 只往 stdout 输出纯文本（`structure.outline` / `content` / `results`），
 * 从不输出 JSON `frontmatter` 对象或 `next_actions_hint` 教学字段，因此这两个参数在 CLI 上是纯空操作。
 */
const MCP_ONLY_PARAMS: ReadonlySet<string> = new Set(["frontmatter_raw", "include_hints"]);

/**
 * MCP 入参名 → CLI 形态。
 *
 * 位置参数：`path`（所有工具的文件参数槽）、`heading`（section 的标题槽）、`query` 走 `--search`。
 * 其余同名旗标一律 `--kebab-case`。**这份表与 MCP_ONLY_PARAMS 共同构成漂移守卫的单一事实源**：
 * MCP 新增任何入参，必须在此映射或显式登记进 MCP_ONLY_PARAMS，否则 ① 号断言红；
 * 补了行但 CLI 没实现，② 号断言红。
 */
const PARAM_TO_CLI: Record<string, CliForm> = {
  // —— 位置参数 ——
  path: { token: POSITIONAL },
  heading: { token: POSITIONAL },
  // —— 有专属取舍的旗标 ——
  query: { token: "--search", sample: ["a.md", "--search", "q"] },
  section_line: { token: "--line", sample: ["a.md", "--line", "1"] },
  // —— 其余同名旗标（`--kebab-case`）——
  doc_version: { token: "--doc-version", sample: ["a.md", "--doc-version", "stamp"] },
  outline_from_line: {
    token: "--outline-from-line",
    // outline 续读必须与 doc_version 成对给（MCP 挂了 refine，CLI 等价校验）
    sample: ["a.md", "--outline-from-line", "1", "--doc-version", "stamp"],
  },
  depth: { token: "--depth", sample: ["a.md", "--line", "1", "--depth", "0"] },
  content_offset: { token: "--content-offset", sample: ["a.md", "--line", "1", "--content-offset", "0"] },
  start_from_line: { token: "--start-from-line", sample: ["a.md", "--line", "1", "--start-from-line", "1"] },
  limit: { token: "--limit", sample: ["a.md", "--search", "q", "--limit", "1"] },
  context: { token: "--context", sample: ["a.md", "--search", "q", "--context", "0"] },
  case_sensitive: { token: "--case-sensitive", sample: ["a.md", "--search", "q", "--case-sensitive"] },
  rank: { token: "--rank", sample: ["a.md", "--search", "q", "--rank", "bm25"] },
};

interface WireTool {
  name: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
}

/** 起真实 server，走 tools/list 取 wire 上的参数面 */
async function listWireTools(): Promise<WireTool[]> {
  const server = createSmartReadServer(new Runtime({ configPath: ABSENT_CONFIG }));
  const client = new Client({ name: "parity-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.listTools();
  await client.close();
  await server.close();
  return result.tools;
}

let TOOLS: WireTool[];

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  TOOLS = await listWireTools();
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("漂移守卫 ①：MCP 每个入参都有 CLI 形态映射或显式 MCP_ONLY_PARAMS 声明", () => {
  it("tools/list 恰好暴露三工具（与 AGENTS §2.1 一致）", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(["smart_read_outline", "smart_read_search", "smart_read_section"]);
  });

  it("每个工具的每个 property 都在 PARAM_TO_CLI 或 MCP_ONLY_PARAMS 中，且不重叠", () => {
    for (const tool of TOOLS) {
      const props = tool.inputSchema?.properties ?? {};
      const keys = Object.keys(props);
      expect(keys.length, `${tool.name} 没有任何 property，协议面异常`).toBeGreaterThan(0);
      for (const prop of keys) {
        const inCli = Object.prototype.hasOwnProperty.call(PARAM_TO_CLI, prop);
        const mcpOnly = MCP_ONLY_PARAMS.has(prop);
        expect(
          inCli || mcpOnly,
          `${tool.name} 的入参 "${prop}" 既不在 PARAM_TO_CLI 也不在 MCP_ONLY_PARAMS：请同步更新映射或显式豁免`,
        ).toBe(true);
        expect(inCli && mcpOnly, `${tool.name} 的入参 "${prop}" 不能同时出现在 PARAM_TO_CLI 和 MCP_ONLY_PARAMS`).toBe(
          false,
        );
      }
    }
  });

  it("PARAM_TO_CLI 与 MCP_ONLY_PARAMS 没有多余的键（防残留旧映射掩盖改名/删除）", () => {
    const allProps = new Set<string>();
    for (const tool of TOOLS) {
      for (const prop of Object.keys(tool.inputSchema?.properties ?? {})) allProps.add(prop);
    }
    for (const mapped of Object.keys(PARAM_TO_CLI)) {
      expect(
        allProps.has(mapped),
        `PARAM_TO_CLI 里的 "${mapped}" 已不是任何工具的入参（可能已改名/删除），请同步清理`,
      ).toBe(true);
    }
    for (const mcpOnly of MCP_ONLY_PARAMS) {
      expect(
        allProps.has(mcpOnly),
        `MCP_ONLY_PARAMS 里的 "${mcpOnly}" 已不是任何工具的入参（可能已改名/删除），请同步清理`,
      ).toBe(true);
    }
  });

  it("CLI_PARAM_SPECS 与 PARAM_TO_CLI 的非位置旗标一一对应（单一映射源不漂移）", () => {
    const specByMcp = Object.fromEntries(Object.values(CLI_PARAM_SPECS).map((s) => [s.mcp, s.flag]));
    const nonPositional = Object.fromEntries(
      Object.entries(PARAM_TO_CLI)
        .filter(([, form]) => form.token !== POSITIONAL)
        .map(([mcp, form]) => [mcp, form.token]),
    );
    expect(specByMcp).toEqual(nonPositional);
  });
});

describe("漂移守卫 ②：每个非位置旗标 CLI 真能解析", () => {
  it("每个非位置旗标的最小命令行都能被 parseArgs 接受", () => {
    for (const [param, form] of Object.entries(PARAM_TO_CLI)) {
      if (form.token === POSITIONAL) continue;
      expect(form.token.startsWith("--"), `入参 "${param}" 的 CLI 形态 "${form.token}" 不是长旗标`).toBe(true);
      expect(form.sample, `入参 "${param}"→"${form.token}" 缺少最小命令行样本`).toBeDefined();
      const result = parseArgs(form.sample!);
      expect(
        result.ok,
        `入参 "${param}"→"${form.token}" 的 CLI 未认该旗标（parseArgs 拒绝）：${result.ok ? "" : result.message}`,
      ).toBe(true);
    }
  });
});

describe("漂移守卫 ③：参考手册中英文契约文档按工具参数表覆盖 tools/list 全部入参", () => {
  const ROOT = fileURLToPath(new URL("../../", import.meta.url));
  const REFERENCE_DOCS = ["docs/reference.md", "docs/reference.zh-CN.md"];

  /** 截取 `### 3.x \`<toolName>\`` 到下一个 `### ` / `## ` / EOF 之间的工具专属章节 */
  const toolSection = (content: string, toolName: string): string => {
    const header = new RegExp(`^###\\s+[^\\n]*\`${toolName}\`[^\\n]*$`, "m");
    const m = header.exec(content);
    expect(m, `缺少工具章节标题 \`${toolName}\``).toBeTruthy();
    const rest = content.slice(m!.index + m![0].length);
    const next = /^#{2,3}\s+/m.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
  };

  it("每个工具的每个入参都出现在 docs/reference.md 与 docs/reference.zh-CN.md 对应工具章节的参数表首列", () => {
    for (const file of REFERENCE_DOCS) {
      const content = readFileSync(join(ROOT, file), "utf8");
      for (const tool of TOOLS) {
        const section = toolSection(content, tool.name);
        for (const prop of Object.keys(tool.inputSchema?.properties ?? {})) {
          const tableRow = new RegExp(`^\\|\\s*[^|\\n]*\`${prop}\`[^|\\n]*\\|`, "m");
          expect(tableRow.test(section), `${file} 的 ${tool.name} 章节参数表首列缺少入参 "${prop}"，请同步更新`).toBe(
            true,
          );
        }
      }
    }
  });

  it("参考手册与 README 不再把已删除旧参数（upto / session_id / document_id）列为有效参数行", () => {
    const retiredRow = /^\|\s*`(?:upto|session_id|document_id)`\s*\|/m;
    for (const file of [...REFERENCE_DOCS, "README.md", "docs/README.zh-CN.md"]) {
      const content = readFileSync(join(ROOT, file), "utf8");
      expect(retiredRow.test(content), `${file} 的参数表里残留已删除旧参数行`).toBe(false);
    }
  });
});
