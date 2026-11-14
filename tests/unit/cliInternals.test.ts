/**
 * CLI 内部约定的单测（2026-11-14 审查返修项）。
 *
 * 这里测的是**进程内**事实——in-process 调 `runCli` / `render` 才能观察的东西。
 * 进程级事实（stdout 字节、退出码）在 tests/integration/cli-actions.test.ts。
 *
 * 覆盖：
 * - `#7` 诊断经 `CliRun` 返回，不直接写流（in-process 调用看得到）
 * - `#7` 分词器只在 outline / search 解析（section 不付 jieba 词典成本）
 * - `#11` search 的 `total_hits` 形态异常时返回 null，不伪装成零命中
 * - `#1` `composeOutput` 的结果恰好以一个换行收尾
 */
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeOutput, outlineWindowText, searchText, sectionText } from "../../src/cli/render.js";
import { runCli } from "../../src/cli/main.js";
import { Runtime } from "../../src/runtime.js";
import type { Envelope } from "../../src/types.js";
import { TMP } from "../helpers/cli.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = join(FIXTURES, "structured-3-levels.md");
const ABSENT_CONFIG = join(TMP, "absent-config.json");

/** 造一个只有 payload 的最小信封（只测访问器，不跑业务） */
const envelopeWith = (payload: unknown): Envelope => ({ structure_level: "full", payload_bytes: 0, payload });

describe("#1 composeOutput：结果恰好以一个换行收尾", () => {
  it("无尾换行的文本 ⇒ 补一个", () => {
    expect(composeOutput("abc")).toBe("abc\n");
  });

  it("已带一个尾换行 ⇒ 不再叠加（section 的节末空行就是这样）", () => {
    expect(composeOutput("abc\n")).toBe("abc\n");
  });

  it("带多个尾换行 ⇒ 原样保留，不裁剪（那是正文内容，不是格式）", () => {
    expect(composeOutput("abc\n\n")).toBe("abc\n\n");
  });

  it("空文本 ⇒ 空串（不是单个换行）", () => {
    expect(composeOutput("")).toBe("");
  });
});

describe("#11 search 访问器：计数缺失按形态错误返回 null", () => {
  const okPayload = { results: "1 exact: x", total_hits: 1, shown_hits: 1, truncated: false };

  it("完整形态 ⇒ 正常取值", () => {
    expect(searchText(envelopeWith(okPayload))).toEqual({
      text: "1 exact: x",
      totalHits: 1,
      shownHits: 1,
      truncated: false,
    });
  });

  it("total_hits 缺失 ⇒ null，不静默折成 0（那会把形态漂移伪装成「无命中」）", () => {
    const { total_hits: _omit, ...withoutTotal } = okPayload;
    void _omit;
    expect(searchText(envelopeWith(withoutTotal))).toBeNull();
  });

  it("shown_hits 缺失 ⇒ null", () => {
    const { shown_hits: _omit, ...withoutShown } = okPayload;
    void _omit;
    expect(searchText(envelopeWith(withoutShown))).toBeNull();
  });

  it("total_hits 是字符串 ⇒ null（不做隐式转换）", () => {
    expect(searchText(envelopeWith({ ...okPayload, total_hits: "1" }))).toBeNull();
  });

  it("results 不是字符串 ⇒ null", () => {
    expect(searchText(envelopeWith({ ...okPayload, results: 42 }))).toBeNull();
  });
});

describe("其余访问器：形态不符一律 null，不抛异常", () => {
  it("outline：structure.outline 缺失 ⇒ null", () => {
    expect(outlineWindowText(envelopeWith({ structure: {} }))).toBeNull();
    expect(outlineWindowText(envelopeWith({}))).toBeNull();
    expect(outlineWindowText(envelopeWith(null))).toBeNull();
  });

  it("section：content 缺失 ⇒ null", () => {
    expect(sectionText(envelopeWith({}))).toBeNull();
    expect(sectionText(envelopeWith({ content: null }))).toBeNull();
  });

  it("payload 是数组 / 原始值时一律 null（不是对象就不是 payload 形态）", () => {
    expect(outlineWindowText(envelopeWith([1, 2]))).toBeNull();
    expect(sectionText(envelopeWith("text"))).toBeNull();
  });
});

describe("#7 诊断经 CliRun 返回（in-process 可见，不依赖捕获 process.stderr）", () => {
  it("section 截断：stderr 里有续读指引，stdout 只有正文", async () => {
    // 「服务划分」正文很短；用 --content-offset 落过末尾触发「Already at the end」notice
    const run = await runCli({ action: "section", path: STRUCTURED, sectionLine: 5, contentOffset: 99_999 });
    expect(run.code).toBe(0);
    expect(run.stderr.join("\n")).toContain("Already at the end");
    expect(run.stdout).not.toContain("Already at the end");
  });

  it("成功且无异常：stderr 为空数组（不是含空串的数组）", async () => {
    const run = await runCli({ action: "section", path: STRUCTURED, heading: "服务划分" });
    expect(run.code).toBe(0);
    expect(run.stderr).toEqual([]);
  });

  it("业务失败：stdout 为空、stderr 恰好一条", async () => {
    const run = await runCli({ action: "section", path: STRUCTURED, heading: "不存在的章节" });
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toHaveLength(1);
  });

  it("搜索无命中：退出码 1，stderr 单行", async () => {
    const run = await runCli({ action: "search", path: STRUCTURED, query: "zzzznotfound" });
    expect(run.code).toBe(1);
    expect(run.stderr).toHaveLength(1);
  });

  it("文件不存在：退出码 2（响应无 doc_version ⇒ 文件没读成）", async () => {
    const run = await runCli({ action: "outline", path: join(TMP, "absent.md") });
    expect(run.code).toBe(2);
  });
});

describe("#7 分词器只在 outline / search 解析（section 不付词典成本）", () => {
  it("Runtime 默认分词器是内置 ICU——section 路径不替换它", () => {
    const rt = new Runtime({ configPath: ABSENT_CONFIG });
    // 这条钉的是"默认可用"这一前提：section 不调 resolveTagTokenizer，
    // 于是拿到的永远是构造时的 ICU，不会付 jieba 的词典初始化
    expect(rt.tagTokenizer.name).toBe("icu");
  });
});
