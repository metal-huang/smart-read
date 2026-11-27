/**
 * 裁定 24 的定位器契约（DESIGN 章节定位凭据改判 §6）：定位凭据是目录那一行本身。
 *
 * 断言口径（2026-09-26 变异测试后定下的规矩）：**钉机器可读的值，不钉文案**——坐标一律断
 * `payload.line_range` 与回复里的 `section_line=N` 数字（裁定 32 §6.2 起hint 不再印 `upto=`，
 * 结束行只在目录尾注与 breadcrumb 里作导航），措辞只断关键词。改文案不该动测试，
 * 但新坐标报错一个数字就必须误红（变异测试里有两条"把新坐标报错值"的变异就是这样活下来的）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope, OutlineEntry, ToolName } from "../../src/types.js";
import { createSmartReadServer } from "../../src/server.js";
import { Runtime } from "../../src/runtime.js";
import { CONFIG } from "../../src/config.js";
import { outlineEntries } from "../../tools/csv.js";
import { forwardSlash, expectDisplayPath } from "../helpers/paths.js";

const TMP = fileURLToPath(new URL("../.tmp/ruling24/", import.meta.url));
const DOC = `${TMP}locator.md`;
const LONG_DOC = `${TMP}long-heading.md`;
const HASH_DOC = `${TMP}hash-heading.md`;
const FLAT_DOC = `${TMP}no-heading.md`;
/** 裁定 25 钉子载体：一层父节带三个子节（中间子节才有 prev/next 双向邻位） */
const SIB_DOC = `${TMP}siblings.md`;
/** 裁定 25 钉子载体：足够长的无标题散文，保证分出 ≥2 个段落组 */
const CHUNKS_DOC = `${TMP}multi-chunks.md`;
/** 裁定 27 钉子载体：一节高频词足够多，目录行印出 {…} 尾注与 [tags] 两段（对齐"服务划分"真实现场） */
const WHOLE_DOC = `${TMP}whole-line.md`;
/** 裁定 27 钉子载体：单节 UTF-8 字节数破千（正文量足够大），尾注规模段印成 4-5 位数直印字节 */
const KSCALE_DOC = `${TMP}k-scale.md`;
/** 裁定 27 对抗载体：真标题自带尾巴——非数字 {…}、逐字撞尾注数字格式，外加《2 参考》短标题 */
const ADV_DOC = `${TMP}adversarial-tail.md`;
/** 双后继对抗载体（2026-10-10 对抗审查红项）：嵌套末容器（东一乙）与全文末容器（西）两种形态 */
const NEST_DOC = `${TMP}nested-container.md`;

/** 首标题前有散文、末尾有无标题散文、中间有一对同名节 */
const BODY = [
  "开头两句散文，故意落在首个标题之前，用来制造查无区。",
  "第二句。",
  "",
  "# 安装指南",
  "正文甲。",
  "",
  "## 2.1 配置",
  "配置第一段。",
  "配置第二段。",
  "",
  "# 运行",
  "正文乙。",
  "",
  "## 2.1 配置",
  "这是第二个同名节的正文，与上面那节靠行号区分。",
  "",
  "末尾还有两行不属于任何标题的散文。",
  "它会被最后一节吸收。",
].join("\n");

/** 标题长过大纲截断闸：钉「照抄目录那一行」的字面承诺（抄回来的就是被截断的样子） */
const LONG_TITLE = `超长标题${"字".repeat(CONFIG.outlineLineMaxChars + 50)}结尾`;
const FLAT_BODY = Array.from({ length: 14 }, (_, i) => `这是第 ${i + 1} 句散文，没有标题结构。`).join("\n\n");

/** 裁定 27：服务划分那类现场——一节正文反复出现同一批业务词，目录行尾注后必印 [tags] */
const WHOLE_BODY = [
  "# 服务治理手册",
  "服务治理覆盖划分与部署两条主线。",
  "",
  "## 服务划分",
  "服务划分负责按业务边界切分系统。划分要贴着业务走，业务边界就是服务边界。划分错了，业务会反复跨服务调用。",
  "",
  "### 划分原则",
  "业务优先，边界清晰，负责到底。",
  "",
  "### 常见错误",
  "按技术分层划分是常见错误，业务被切散。",
  "",
  "## 部署",
  "部署正文。",
].join("\n");

/** 裁定 27：单节正文顶到 UTF-8 字节数破千，尾注规模段直印千位以上数字 */
const KSCALE_BODY = [
  "# 长节文档",
  "引子。",
  "",
  "## 业务连续性设计",
  "业务连续性要求系统在故障时仍能服务，预案要覆盖机房级中断。".repeat(80),
  "",
  "## 附录",
  "附录正文。",
].join("\n");

/** 裁定 27 对抗：真标题自带 {…} 尾巴（非数字 / 逐字撞尾注数字格式）与《2 参考》短标题同处一档 */
const ADV_BODY = [
  "# 对抗样本",
  "引子。",
  "",
  "## 配置项 {experimental}",
  "实验配置的正文，标题自带花括号尾巴。",
  "",
  "## 配置 {5-20 2 332}",
  "这个标题逐字撞了尾注的数字格式。",
  "",
  "## 配置",
  "普通配置的正文。",
  "",
  "## 2 参考",
  "参考正文。",
].join("\n");

async function setup() {
  const server = createSmartReadServer(new Runtime({ configPath: join(TMP, "absent-config.json") }));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client };
}

async function call(client: Client, name: ToolName, args: Record<string, unknown>): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text;
  return JSON.parse(text) as Envelope;
}

const contentOf = (env: Envelope): string => (env.payload as { content?: string }).content ?? "";
const rangeOf = (env: Envelope): [number, number] => (env.payload as { line_range: [number, number] }).line_range;
/** Agent 实际能读到的字（失败原因 + notices）：只用来断关键词，不钉整句 */
const textOf = (env: Envelope): string => `${env.error ?? ""} ${(env.notices ?? []).join(" / ")}`;

/** 取目录：测试手里的线索与 Agent 看到的一模一样，不许预读源文件坐标 */
async function toc(client: Client, path: string) {
  const env = await call(client, "smart_read_outline", { path });
  const structure = (env.payload as { structure: Parameters<typeof outlineEntries>[0] }).structure;
  return { env, entries: outlineEntries(structure), wire: structure.outline as string };
}

const byTitle = (entries: OutlineEntry[], title: string): OutlineEntry => entries.find((e) => e.title.includes(title))!;

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  writeFileSync(DOC, BODY, "utf8");
  writeFileSync(LONG_DOC, `# 头部\n引子。\n\n## ${LONG_TITLE}\n这一节的正文。\n`, "utf8");
  writeFileSync(HASH_DOC, "# #define 用法\n甲文。\n\n## #define 用法\n乙文。\n", "utf8");
  writeFileSync(
    NEST_DOC,
    [
      "# 东",
      "东正文。",
      "",
      "## 东一",
      "东一正文。",
      "",
      "### 东一甲",
      "东一甲正文。",
      "",
      "### 东一乙",
      "东一乙正文。",
      "",
      "#### 东一乙丙",
      "东一乙丙正文。",
      "",
      "## 东二",
      "东二正文。",
      "",
      "# 西",
      "西正文。",
      "",
      "## 西一",
      "西一正文。",
      "",
      "### 西一甲",
      "西一甲正文。",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(FLAT_DOC, FLAT_BODY, "utf8");
  writeFileSync(
    SIB_DOC,
    ["# 父节", "父节正文。", "", "## 甲", "甲正文。", "", "## 乙", "乙正文。", "", "## 丙", "丙正文。"].join("\n"),
    "utf8",
  );
  writeFileSync(
    CHUNKS_DOC,
    Array.from({ length: 600 }, (_, i) => `这是第 ${i + 1} 句散文，没有标题结构。`).join("\n\n"),
    "utf8",
  );
  writeFileSync(WHOLE_DOC, WHOLE_BODY, "utf8");
  writeFileSync(KSCALE_DOC, KSCALE_BODY, "utf8");
  writeFileSync(ADV_DOC, ADV_BODY, "utf8");
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("裁定 24：单定位凭据的几种写法", () => {
  it("只给行号（旧契约下缺 doc_version 会被 -32602 拒掉）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      section_line: byTitle(entries, "2.1 配置").line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full");
    expect(contentOf(rs)).toContain("配置第一段");
  });

  it("只给标题：与只给行号读到逐字相同的正文", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const target = byTitle(entries, "安装指南");
    const byHeading = await call(client, "smart_read_section", {
      heading: "# 安装指南",
      path: DOC,
      doc_version: env.doc_version!,
    });
    const byLine = await call(client, "smart_read_section", {
      section_line: target.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(byHeading)).toBe(contentOf(byLine));
    expect(rangeOf(byHeading)).toEqual(target.line_range);
  });

  it("整行照抄（标题 + 起始行）：一致时一条 notices 都不该有", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const target = byTitle(entries, "安装指南");
    const rs = await call(client, "smart_read_section", {
      heading: "# 安装指南",
      section_line: target.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.notices ?? []).toEqual([]);
    expect(rangeOf(rs)).toEqual(target.line_range);
  });

  it("被截断显示的超长标题：连尾巴一起抄回来也要定位到那一节", async () => {
    const { client } = await setup();
    const { env, wire } = await toc(client, LONG_DOC);
    const displayed = wire.split("\n").find((l) => l.includes("超长标题"))!;
    expect(displayed).toContain("truncated"); // 前提：目录上印的就是截断后的样子
    const range = /\{(\d+)-(\d+) /.exec(displayed)!;
    const rs = await call(client, "smart_read_section", {
      heading: displayed.split(" {")[0],
      path: LONG_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full");
    expect(rangeOf(rs)).toEqual([Number(range[1]), Number(range[2])]);
    // 这一节的标题本身就顶到单节预算，正文会落到下一窗——定位对不对看 line_range
    expect(contentOf(rs)).toContain("超长标题");
  });

  it("标题自带井号：整行抄回来各归各节，剥井号两侧必须对称", async () => {
    const { client } = await setup();
    const { env } = await toc(client, HASH_DOC);
    const h1 = await call(client, "smart_read_section", {
      heading: "# #define 用法",
      path: HASH_DOC,
      doc_version: env.doc_version!,
    });
    const h2 = await call(client, "smart_read_section", {
      heading: "## #define 用法",
      path: HASH_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(h1)).toContain("甲文");
    expect(contentOf(h2)).toContain("乙文");
    const bare = await call(client, "smart_read_section", {
      heading: "#define 用法",
      path: HASH_DOC,
      doc_version: env.doc_version!,
    });
    expect(bare.structure_level).toBe("full"); // 两节都可能，回候选不猜（裁定 32 §3.1：文档已读，档位照实填）
    expect(textOf(bare)).toContain("candidate sections");
  });
});

describe("裁定 24：三态", () => {
  it("漂移（文件真被改过）：旧戳一律失败（裁定 32 §7）；拿新戳照读，新坐标以数字站在回复里", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const target = byTitle(entries, "运行");
    const original = readFileSync(DOC, "utf8");
    try {
      writeFileSync(DOC, `插入一\n插入二\n插入三\n${original}`, "utf8"); // 真实外部改动：整体下移三行
      // §7 前：拿旧戳继续读，正文照给、只在 notices 里报一句。
      // §7 起：拿旧戳直接失败——旧行号切新版本本就不该允许，让调用方重取目录拿新戳。
      const stale = await call(client, "smart_read_section", {
        heading: "# 运行",
        section_line: target.line_range[0],
        path: DOC,
        doc_version: env.doc_version!,
      });
      expect(stale.payload).toBeNull();
      expect(stale.error).toContain("doc_version does not match the current version");

      // 合法路径：重取目录拿新戳再读——坐标一致，正文照给
      const reopened = await call(client, "smart_read_outline", { path: DOC });
      const fresh = await call(client, "smart_read_section", {
        heading: "# 运行",
        section_line: target.line_range[0],
        path: DOC,
        doc_version: reopened.doc_version,
      });
      expect(fresh.structure_level).toBe("full");
      expect(contentOf(fresh)).toContain("正文乙");
      const shifted: [number, number] = [target.line_range[0] + 3, target.line_range[1] + 3];
      expect(rangeOf(fresh)).toEqual(shifted); // 新坐标报错值或报回旧值都会红
      expect(textOf(fresh)).toContain(`${shifted[0]}-${shifted[1]}`);
    } finally {
      writeFileSync(DOC, original, "utf8");
    }
  });

  it("定位凭据互斥但文件没改：不许说成版本不符（那会骗 Agent 去白重取目录）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const target = byTitle(entries, "运行");
    const rs = await call(client, "smart_read_section", {
      heading: "# 运行",
      section_line: byTitle(entries, "安装指南").line_range[0], // 行号指向另一节，文件从未改动
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(rs)).toContain("正文乙");
    expect(textOf(rs)).toContain("file version is unchanged");
    expect(textOf(rs)).not.toContain("does not match the current version");
    expect(rangeOf(rs)).toEqual(target.line_range);
  });

  it("文头零散行（首标题前）直读：返回该区域原文，不是章节（路径为 null），hint 指第一节", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const first = entries[0]!;
    const rs = await call(client, "smart_read_section", {
      section_line: 1,
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full");
    // 区域 = 第 1 行到首标题前（机器可读坐标钉死，裁定① 2026-09-27：散行行号不再吃查无响应包装）
    expect(rangeOf(rs)).toEqual([1, first.line_range[0] - 1]);
    expect(contentOf(rs)).toContain("开头两句散文");
    // 2026-11-27：section_id 已从 wire 移除，此处断言它不存在；"不是章节"的真语义由 section_path 为 null 承担
    const pl = rs.payload as { section_path: string | null } & Record<string, unknown>;
    expect("section_id" in pl).toBe(false);
    expect(pl.section_path).toBeNull();
    expect(textOf(rs)).toContain("preamble");
    expect((rs.next_actions_hint ?? []).some((h) => h.includes(`section_line=${first.line_range[0]}`))).toBe(true);
  });

  it("查无（行号超出全文）：给最近一节的完整可抄坐标，且那对数字真在目录上", async () => {
    const { client } = await setup();
    const { env, wire } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      section_line: 999_999,
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    const m = /The nearest section is "(.+?)"; copy section_line=(\d+) \(its range is lines \d+-(\d+)\)/.exec(
      textOf(rs),
    );
    expect(m).toBeTruthy();
    expect(wire).toContain(`{${m![2]}-${m![3]} `); // 报出来的那对坐标必须是目录上印着的一行
    expect(wire).toContain(m![1]); // 报出来的标题也在目录上
    expectDisplayPath(textOf(rs), DOC); // 台账 P2尾巴③：查无文案里的文档路径过 displayPath
  });

  it("查无（标题不存在）：候选或目录头部坐标，总得给出能抄的东西", async () => {
    const { client } = await setup();
    const { env } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      heading: "运维手册",
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    expect(textOf(rs)).toContain("matches heading");
    expect(textOf(rs)).toMatch(/section_line=\d+/);
    expectDisplayPath(textOf(rs), DOC); // 台账 P2尾巴③：查无文案里的文档路径过 displayPath
  });

  it("抄回来的标题比目录上印的还长：不许静默读成一节，回候选", async () => {
    const { client } = await setup();
    const { env } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      heading: "# 安装指南与卸载说明",
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    expect(contentOf(rs)).toBe("");
    expect(textOf(rs)).toMatch(/section_line=\d+/);
  });

  it("同名两节不给行号：回候选清单不猜；带上行号即消歧", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const dup = entries.filter((e) => e.title.includes("2.1 配置"));
    expect(dup).toHaveLength(2);
    const ambiguous = await call(client, "smart_read_section", {
      heading: "2.1 配置",
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(ambiguous.structure_level).toBe("full"); // 裁定 32 §3.1：文档已读，档位照实填（不再谎报 none）
    expect(textOf(ambiguous)).toContain(`matched ${dup.length} candidate sections`);
    expectDisplayPath(textOf(ambiguous), DOC); // 台账 P2尾巴③：候选清单文案里的文档路径过 displayPath
    for (const entry of dup) {
      const resolved = await call(client, "smart_read_section", {
        heading: "2.1 配置",
        section_line: entry.line_range[0],
        path: DOC,
        doc_version: env.doc_version!,
      });
      expect(rangeOf(resolved)).toEqual(entry.line_range); // 行号没参与消歧就会红
    }
  });
});

describe("裁定 24：无结构文档走同一套", () => {
  it("降级文档：抄目录那行假名字能读且不多话；行号超界给最近一组的坐标", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, FLAT_DOC);
    expect(env.structure_level).toBe("paragraphs");
    const group = entries[0];
    const rs = await call(client, "smart_read_section", {
      heading: group.title,
      section_line: group.line_range[0],
      path: FLAT_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(rs)).toContain("这是第 1 句散文");
    expect(rs.notices ?? []).toEqual([]);
    const beyond = await call(client, "smart_read_section", {
      section_line: 99_999,
      path: FLAT_DOC,
      doc_version: env.doc_version!,
    });
    expect(textOf(beyond)).toMatch(/section_line=\d+/);
  });

  it("降级文档段组缝隙：行号不属于任何组时查无并给可抄坐标", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, CHUNKS_DOC);
    expect(entries.length).toBeGreaterThan(1);
    const gap = entries[0].line_range[1] + 1;
    expect(gap).toBeLessThan(entries[1].line_range[0]);
    const rs = await call(client, "smart_read_section", {
      section_line: gap,
      path: CHUNKS_DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.structure_level).toBe("paragraphs");
    expect(contentOf(rs)).toBe("");
    expect(rs.error).toContain("outside every section range");
    expect(textOf(rs)).toMatch(/section_line=\d+/);
  });
});

describe("裁定 24/28/30：hint 用目录那一行抄得到的值 + 写实的 path + 版本戳", () => {
  it("下钻与续读 hint 用行号范围、带写实的 path、带 doc_version（裁定 30：回传它=并发校验）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      section_line: entries[0].line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    const hints = (rs.next_actions_hint ?? []).filter((x) => x.startsWith("smart_read_section("));
    expect(hints.length).toBeGreaterThan(0);
    for (const h of hints) {
      expect(h).toContain(`doc_version=${JSON.stringify(env.doc_version!)}`);
      expect(h).toMatch(/section_line=\d+/);
      expect(h).toContain(`path=${JSON.stringify(forwardSlash(DOC))}`); // 裁定 28：path 必填，hint 里的值必须让调用直接成功
    }
  });

  it("hint 串照抄即可成功调用：path、行号与版本戳都是真值（裁定 28/30 钉子）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const rs = await call(client, "smart_read_section", {
      section_line: entries[0].line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    // 叶子节的下一节定位凭据就是它自己那份可抄凭据：取第一条 section hint 原样回放
    const hint = (rs.next_actions_hint ?? []).find((h) => h.startsWith("smart_read_section("))!;
    const m = /^smart_read_section\(section_line=(\d+), depth=\d+, path=(".*"), doc_version=(".*")\)$/.exec(hint);
    expect(m).toBeTruthy();
    const copied = await call(client, "smart_read_section", {
      section_line: Number(m![1]),
      path: JSON.parse(m![2]) as string,
      doc_version: JSON.parse(m![3]) as string,
    });
    expect(copied.structure_level).toBe("full");
    // 裁定 32 §6.2：hint 只印起始行，起止区间改从目录条目读（不再是 upto 参数位，也不再是原响应的 line_range）
    const pointed = entries.find((e) => e.line_range[0] === Number(m![1]))!;
    expect(rangeOf(copied)).toEqual(pointed.line_range);
    expect(copied.notices ?? []).toEqual([]); // 坐标一致时一句废话都不该有
  });
});

/** 裁定 25（2026-09-27）：breadcrumb / 叶子节 hint 不再回 section_id，一律给可抄定位凭据（status 工具已由裁定 26 删除） */
describe("裁定 25：回声表面一律回可抄定位凭据", () => {
  // 裁定 32 §6.2：breadcrumb 载荷**不改字段名**（仍是 line/upto/title，那是导航信息），
  // 改的是"哪个是入参"——line 照抄给 section_line；upto 已不是入参，只作结束行参考。
  interface Handle {
    line: number;
    upto: number;
    title: string;
  }
  const breadcrumbOf = (env: Envelope): { parent?: Handle; prev?: Handle; next?: Handle; siblings_total: number } =>
    (env.payload as { breadcrumb: { parent?: Handle; prev?: Handle; next?: Handle; siblings_total: number } })
      .breadcrumb;

  it("中间子节的 breadcrumb 三向定位凭据：{line, upto, title} 与目录尾注同源，且每一个都能抄回 section 读到对应节", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, SIB_DOC);
    const mid = byTitle(entries, "乙");
    const rs = await call(client, "smart_read_section", {
      section_line: mid.line_range[0],
      path: SIB_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(rs)).toContain("乙正文");
    const bc = breadcrumbOf(rs);
    expect(bc).toEqual({
      parent: {
        line: byTitle(entries, "父节").line_range[0],
        upto: byTitle(entries, "父节").line_range[1],
        title: "父节",
      },
      prev: {
        line: byTitle(entries, "甲").line_range[0],
        upto: byTitle(entries, "甲").line_range[1],
        title: "甲",
      },
      next: {
        line: byTitle(entries, "丙").line_range[0],
        upto: byTitle(entries, "丙").line_range[1],
        title: "丙",
      },
      siblings_total: 2,
    });
    // 钉子①：定位凭据不需要回大纲、不需要任何换算，照抄即读（title 只是给人看的，定位靠 line/upto）
    for (const [handle, text] of [
      [bc.next!, "丙正文"],
      [bc.prev!, "甲正文"],
      [bc.parent!, "父节正文"],
    ] as const) {
      const copied = await call(client, "smart_read_section", {
        section_line: handle.line,
        path: SIB_DOC,
        doc_version: env.doc_version!,
      });
      expect(rangeOf(copied)).toEqual([handle.line, handle.upto]);
      expect(contentOf(copied)).toContain(text);
      expect(copied.notices ?? []).toEqual([]); // 坐标一致时一句废话都不该有
    }
  });

  it("读完叶子节：hint 指文档顺序上的下一节（跨级也算）；全文最后一节回退 search", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    const dup = entries.filter((e) => e.title.includes("2.1 配置"));
    // 配置一是叶子：文档序的下一节不是同级兄弟（它没有），而是父节的下一个兄弟「# 运行」
    const run = byTitle(entries, "运行");
    const leaf = await call(client, "smart_read_section", {
      section_line: dup[0]!.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(leaf.next_actions_hint).toEqual([
      `smart_read_section(section_line=${run.line_range[0]}, depth=0, path=${JSON.stringify(forwardSlash(DOC))}, doc_version=${JSON.stringify(env.doc_version!)})`,
    ]);
    // 配置二是全文最后一节（末尾散行已被它吸收）：没有下一节，回退 search（status 已随裁定 26 删除）
    const last = await call(client, "smart_read_section", {
      section_line: dup[1]!.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(last.next_actions_hint).toEqual([
      `smart_read_search(query='<keywords_or_question>', path=${JSON.stringify(forwardSlash(DOC))})`,
    ]);
  });

  it("读完容器节：hint 两种走法并列给全——第一个子节（展开）与文档顺序下一节（跳过子树），行号由服务端算好", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, DOC);
    // 「安装指南」是容器节：第一个子节是首个「2.1 配置」，文档序下一节（跳过子树）是「# 运行」
    const guide = byTitle(entries, "安装指南");
    const cfg = byTitle(entries, "2.1 配置");
    const run = byTitle(entries, "运行");
    const rs = await call(client, "smart_read_section", {
      section_line: guide.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rs.next_actions_hint).toEqual([
      `smart_read_section(section_line=${cfg.line_range[0]}, depth=0, path=${JSON.stringify(forwardSlash(DOC))}, doc_version=${JSON.stringify(env.doc_version!)})`,
      `smart_read_section(section_line=${run.line_range[0]}, depth=0, path=${JSON.stringify(forwardSlash(DOC))}, doc_version=${JSON.stringify(env.doc_version!)})`,
      `smart_read_search(query='<keywords_or_question>', path=${JSON.stringify(forwardSlash(DOC))})`,
    ]);
    // 第二条（跳过子树）照抄即读：必须落在「# 运行」那一节，而不是容器节的子树里
    const copied = await call(client, "smart_read_section", {
      section_line: run.line_range[0],
      path: DOC,
      doc_version: env.doc_version!,
    });
    expect(rangeOf(copied)).toEqual(run.line_range);
    expect(contentOf(copied)).toContain("正文乙");
  });

  it("双后继对抗形态：嵌套末容器不丢祖先层兄弟，全文末容器只有展开一条（2026-10-10 对抗审查红项钉子）", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, NEST_DOC);
    const sec = (e: OutlineEntry) =>
      `smart_read_section(section_line=${e.line_range[0]}, depth=0, path=${JSON.stringify(forwardSlash(NEST_DOC))}, doc_version=${JSON.stringify(env.doc_version!)})`;
    // 嵌套末容器「东一乙」：子树后本层无右兄弟，答案在祖先层「东二」——三态接力必须逐层找到它
    const mid = await call(client, "smart_read_section", {
      section_line: byTitle(entries, "东一乙").line_range[0],
      path: NEST_DOC,
      doc_version: env.doc_version!,
    });
    expect(mid.next_actions_hint).toEqual([
      sec(byTitle(entries, "东一乙丙")),
      sec(byTitle(entries, "东二")),
      expect.stringContaining("smart_read_search("),
    ]);
    // 照抄第二条即落在祖先层兄弟，而不是本层兜圈子
    const copied = await call(client, "smart_read_section", {
      section_line: byTitle(entries, "东二").line_range[0],
      path: NEST_DOC,
      doc_version: env.doc_version!,
    });
    expect(rangeOf(copied)).toEqual(byTitle(entries, "东二").line_range);
    // 全文末容器「西」：子树后整棵树到头——只有展开①，没有②
    const last = await call(client, "smart_read_section", {
      section_line: byTitle(entries, "西").line_range[0],
      path: NEST_DOC,
      doc_version: env.doc_version!,
    });
    expect(last.next_actions_hint).toEqual([
      sec(byTitle(entries, "西一")),
      expect.stringContaining("smart_read_search("),
    ]);
  });

  it("降级文档（chunk）：定位凭据同样可抄——breadcrumb.next 指下一组、无父节键，叶子 hint 同款", async () => {
    const { client } = await setup();
    const { env, entries } = await toc(client, CHUNKS_DOC);
    expect(env.structure_level).toBe("paragraphs");
    expect(entries.length).toBeGreaterThanOrEqual(2); // 前提：散文真的被分成了多组
    const first = await call(client, "smart_read_section", {
      section_line: entries[0]!.line_range[0],
      path: CHUNKS_DOC,
      doc_version: env.doc_version!,
    });
    const bc = breadcrumbOf(first);
    expect("parent" in bc).toBe(false); // 段落组没有父节：键继续缺席，不给 null
    expect("prev" in bc).toBe(false);
    expect(bc.next).toEqual({
      line: entries[1]!.line_range[0],
      upto: entries[1]!.line_range[1],
      title: "(Paragraph group 2)", // 降级假名原样当 title
    });
    expect(bc.siblings_total).toBe(entries.length - 1);
    // 抄回下一组，读到的就是第二组原文
    const copied = await call(client, "smart_read_section", {
      section_line: bc.next!.line,
      path: CHUNKS_DOC,
      doc_version: env.doc_version!,
    });
    expect(rangeOf(copied)).toEqual(entries[1]!.line_range);
    expect(copied.notices ?? []).toEqual([]);
    // 叶子 hint：第一组指第二组；最后一组回退 search
    expect(first.next_actions_hint).toEqual([
      `smart_read_section(section_line=${entries[1]!.line_range[0]}, depth=0, path=${JSON.stringify(forwardSlash(CHUNKS_DOC))}, doc_version=${JSON.stringify(env.doc_version!)})`,
    ]);
    const lastEntry = entries[entries.length - 1]!;
    const last = await call(client, "smart_read_section", {
      section_line: lastEntry.line_range[0],
      path: CHUNKS_DOC,
      doc_version: env.doc_version!,
    });
    expect(last.next_actions_hint).toEqual([
      `smart_read_search(query='<keywords_or_question>', path=${JSON.stringify(forwardSlash(CHUNKS_DOC))})`,
    ]);
  });
});

/** 裁定 27（2026-09-27）：heading 整行照抄——前三级落空后剥掉目录行自印的 `{…}` 尾注与 `[tags]` 再比（第四级） */
describe("裁定 27：整行照抄（含自印尾巴）走第四级", () => {
  it("整行照抄（{…} 尾注 + [tags]）+ 正确 line：与干净抄法读到同一节、内容逐字一致", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, WHOLE_DOC);
    const target = byTitle(entries, "服务划分");
    const line = wire.split("\n").find((l) => l.startsWith("## 服务划分 {"))!;
    expect(line).toContain(" ["); // 前提：该行印的正是现场形态——尾注后跟着 [tags]
    const clean = await call(client, "smart_read_section", {
      heading: "## 服务划分",
      section_line: target.line_range[0],
      path: WHOLE_DOC,
      doc_version: env.doc_version!,
    });
    const whole = await call(client, "smart_read_section", {
      heading: line,
      section_line: target.line_range[0],
      path: WHOLE_DOC,
      doc_version: env.doc_version!,
    });
    expect(whole.structure_level).toBe("full");
    expect(contentOf(whole)).toBe(contentOf(clean));
    expect(rangeOf(whole)).toEqual(target.line_range);
    expect(whole.notices ?? []).toEqual([]); // 剥尾命中后 line/upto 的核对角色照旧：坐标一致就一句废话没有
  });

  it("只抄一半也行：标题 + {…} 尾注、标题 + [tags] 两种变体各自直达", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, WHOLE_DOC);
    const target = byTitle(entries, "服务划分");
    const line = wire.split("\n").find((l) => l.startsWith("## 服务划分 {"))!;
    expect(line).toContain(" [");
    const noteOnly = line.slice(0, line.indexOf("}") + 1); // `## 服务划分 {起-止 子节数 规模}`
    const tagsOnly = line.replace(/ \{[^}]*\}/, ""); // `## 服务划分 [tags]`
    for (const heading of [noteOnly, tagsOnly]) {
      const rs = await call(client, "smart_read_section", {
        heading,
        path: WHOLE_DOC,
        doc_version: env.doc_version!,
      });
      expect(rs.structure_level).toBe("full");
      expect(rangeOf(rs)).toEqual(target.line_range);
      expect(contentOf(rs)).toContain("服务划分负责按业务边界切分系统");
    }
  });

  it("规模段是千位以上直印字节（2026-10-09 起 k 缩写形废止）：整行照抄同样直达", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, KSCALE_DOC);
    const target = byTitle(entries, "业务连续性设计");
    const line = wire.split("\n").find((l) => l.startsWith("## 业务连续性设计 {"))!;
    expect(line).toMatch(/\{\d+-\d+ \d+ \d{4,}\}/); // 前提：规模段印的真是千位以上直印字节
    const clean = await call(client, "smart_read_section", {
      heading: "## 业务连续性设计",
      path: KSCALE_DOC,
      doc_version: env.doc_version!,
    });
    const whole = await call(client, "smart_read_section", {
      heading: line,
      section_line: target.line_range[0],
      path: KSCALE_DOC,
      doc_version: env.doc_version!,
    });
    expect(whole.structure_level).toBe("full");
    expect(contentOf(whole)).toBe(contentOf(clean));
    expect(rangeOf(whole)).toEqual(target.line_range);
    expect(whole.notices ?? []).toEqual([]);
  });

  it("对抗：真标题以非数字 {…} 结尾——原样命中不误剥；整行照抄时剥的仍只是数字尾注", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, ADV_DOC);
    const target = entries.find((e) => e.title === "## 配置项 {experimental}")!;
    // 原样抄标题：第一遍三级就该命中，根本轮不到第四级；剥子也拒剥非印刷格式（{experimental} 对不上三段数字）
    const bare = await call(client, "smart_read_section", {
      heading: "配置项 {experimental}",
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(bare)).toContain("实验配置的正文");
    expect(rangeOf(bare)).toEqual(target.line_range);
    // 整行照抄它的目录行：第四级剥数字尾注后，非数字的 {experimental} 留在原地照样参与比对
    const line = wire.split("\n").find((l) => l.startsWith("## 配置项 {experimental} {"))!;
    const whole = await call(client, "smart_read_section", {
      heading: line,
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(whole)).toContain("实验配置的正文");
    expect(rangeOf(whole)).toEqual(target.line_range);
  });

  it("对抗：真标题逐字撞尾注数字格式——原样优先命中它自己，不被剥成《配置》", async () => {
    const { client } = await setup();
    const { env, entries, wire } = await toc(client, ADV_DOC);
    const literal = entries.find((e) => e.title === "## 配置 {5-20 2 332}")!;
    // 先原样后剥尾的顺序在这里定生死：剥先的话 `配置 {5-20 2 332}` 会被剥成《配置》、静默读错节
    const bare = await call(client, "smart_read_section", {
      heading: "配置 {5-20 2 332}",
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(bare)).toContain("逐字撞了尾注");
    expect(rangeOf(bare)).toEqual(literal.line_range);
    // 整行照抄它的目录行（尾巴叠尾巴）：第四级只剥我们印的那段，留下的真标题照常比对
    const line = wire.split("\n").find((l) => l.startsWith("## 配置 {5-20 2 332} {"))!;
    const whole = await call(client, "smart_read_section", {
      heading: line,
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(contentOf(whole)).toContain("逐字撞了尾注");
    expect(rangeOf(whole)).toEqual(literal.line_range);
  });

  it("底线不动：《2 参考资料》对《2 参考》仍只回候选不直读——带上尾注外形也一样", async () => {
    const { client } = await setup();
    const { env } = await toc(client, ADV_DOC);
    const plain = await call(client, "smart_read_section", {
      heading: "2 参考资料",
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(plain.structure_level).toBe("full"); // 查无失败：文档已读，档位照实（裁定 32 §3.1）
    expect(contentOf(plain)).toBe("");
    // 第四级只剥我们自印的格式，普通超长文字不受影响：剥完《2 参考资料》仍比印出的《2 参考》长 ⇒ 候选，不直读
    const withTail = await call(client, "smart_read_section", {
      heading: "2 参考资料 {1-2 0 9} [参考]",
      path: ADV_DOC,
      doc_version: env.doc_version!,
    });
    expect(withTail.structure_level).toBe("full"); // 同上
    expect(contentOf(withTail)).toBe("");
  });
});
