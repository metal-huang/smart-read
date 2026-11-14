/**
 * CLI 参数解析单测（DESIGN 20261114_配套CLI与MCP能力对齐 §5.5、验收 4）。
 *
 * 覆盖三件事：
 * ① 动作判定——参数形态怎么落到 outline / section / search；
 * ② 拒绝面——未知旗标、重复旗标、跨动作旗标、越界数值、超长 heading/query 全按用法错误拒
 *   （与 MCP 的 zod strict 同口径，§5.2「两边参数语义不漂移」）；
 * ③ 纯函数性质——`parseIntStrict` 不吃 `Number()` 的宽松面。
 */
import { describe, expect, it } from "vitest";
import { parseArgs, parseIntStrict } from "../../src/cli/args.js";
import { CONFIG } from "../../src/config.js";

/** 断言成功并取 options（失败时把原因打进断言消息，免得只看到一个 undefined） */
function ok(argv: string[]) {
  const r = parseArgs(argv);
  expect(r.ok, r.ok ? "" : `expected success, got: ${r.message}`).toBe(true);
  if (!r.ok) throw new Error(r.message);
  return r.options;
}

/** 断言被拒并返回原因 */
function rejected(argv: string[]): string {
  const r = parseArgs(argv);
  expect(r.ok, `expected rejection for ${JSON.stringify(argv)}`).toBe(false);
  if (r.ok) throw new Error("expected rejection");
  return r.message;
}

describe("动作判定", () => {
  it("只有文件路径 ⇒ outline", () => {
    expect(ok(["a.md"])).toEqual({ action: "outline", path: "a.md" });
  });

  it("位置参数标题 ⇒ section", () => {
    expect(ok(["a.md", "概述"])).toEqual({ action: "section", path: "a.md", heading: "概述" });
  });

  it("--line ⇒ section（只带行号、无标题）", () => {
    expect(ok(["a.md", "--line", "120"])).toEqual({ action: "section", path: "a.md", sectionLine: 120 });
  });

  it("标题与 --line 同给 ⇒ section 两个定位凭据都带（与 MCP 一致：标题定位、行号核对）", () => {
    expect(ok(["a.md", "概述", "--line", "5"])).toEqual({
      action: "section",
      path: "a.md",
      heading: "概述",
      sectionLine: 5,
    });
  });

  it("--search ⇒ search", () => {
    expect(ok(["a.md", "--search", "网关"])).toEqual({ action: "search", path: "a.md", query: "网关" });
  });

  it("--search 优先于位置参数判定，且不接受位置标题", () => {
    expect(rejected(["a.md", "标题", "--search", "q"])).toContain("does not apply to the search action");
  });
});

describe("可复用入参全部到位", () => {
  it("section 的 --depth / --content-offset / --start-from-line", () => {
    expect(ok(["a.md", "--line", "9", "--depth", "2", "--content-offset", "100", "--start-from-line", "12"])).toEqual({
      action: "section",
      path: "a.md",
      sectionLine: 9,
      depth: 2,
      contentOffset: 100,
      startFromLine: 12,
    });
  });

  it("search 的 --context / --limit", () => {
    expect(ok(["a.md", "--search", "q", "--context", "3", "--limit", "5"])).toEqual({
      action: "search",
      path: "a.md",
      query: "q",
      context: 3,
      limit: 5,
    });
  });

  it("-o 三个动作都认", () => {
    expect(ok(["a.md", "-o", "out.md"])).toEqual({ action: "outline", path: "a.md", outputPath: "out.md" });
    expect(ok(["a.md", "h", "-o", "out.md"])).toMatchObject({ action: "section", outputPath: "out.md" });
    expect(ok(["a.md", "--search", "q", "-o", "out.md"])).toMatchObject({ action: "search", outputPath: "out.md" });
  });

  it("--depth 0 与 --content-offset 0 是合法值，不当成缺失", () => {
    expect(ok(["a.md", "--line", "1", "--depth", "0"])).toMatchObject({ depth: 0 });
    expect(ok(["a.md", "--line", "1", "--content-offset", "0"])).toMatchObject({ contentOffset: 0 });
  });
});

describe("拒绝面（全部按用法错误，退出码 2）", () => {
  it("缺文件路径", () => {
    expect(rejected([])).toContain("missing <file.md>");
  });

  it("多余的位置参数", () => {
    expect(rejected(["a.md", "h", "extra"])).toContain("unexpected extra positional argument: extra");
  });

  it("未知旗标", () => {
    expect(rejected(["a.md", "--nope"])).toContain("unknown option: --nope");
  });

  it("重复旗标（不静默取最后一个）", () => {
    expect(rejected(["a.md", "--line", "1", "--line", "2"])).toContain("duplicate option: --line");
  });

  it("旗标缺值", () => {
    expect(rejected(["a.md", "--line"])).toContain("--line requires a value");
  });

  it("跨动作旗标：outline 不接受 --depth", () => {
    expect(rejected(["a.md", "--depth", "1"])).toContain("--depth does not apply to the outline action");
  });

  it("跨动作旗标：search 不接受 --line", () => {
    expect(rejected(["a.md", "--search", "q", "--line", "3"])).toContain("--line does not apply to the search action");
  });

  it("跨动作旗标：section 不接受 --context", () => {
    expect(rejected(["a.md", "--line", "3", "--context", "2"])).toContain(
      "--context does not apply to the section action",
    );
  });

  it("数值越界照 zod：--depth 7 拒（MCP 上限是 6）", () => {
    expect(rejected(["a.md", "--line", "1", "--depth", "7"])).toContain("--depth must be between 0 and 6");
  });

  it("数值越界照 zod：--line 0 拒、--content-offset -1 拒、--limit 0 拒", () => {
    expect(rejected(["a.md", "--line", "0"])).toContain("--line must be at least 1");
    expect(rejected(["a.md", "--line", "1", "--content-offset", "-1"])).toContain(
      "--content-offset must be at least 0",
    );
    expect(rejected(["a.md", "--search", "q", "--limit", "0"])).toContain("--limit must be at least 1");
  });

  it("非整数拒：小数、十六进制、科学计数、空串、纯符号", () => {
    for (const bad of ["1.5", "0x10", "1e3", "", "-", "+5", " 12 "]) {
      expect(rejected(["a.md", "--line", bad]), `expected --line ${JSON.stringify(bad)} to be rejected`).toContain(
        "--line must be an integer",
      );
    }
  });

  it("空标题拒（MCP 侧是 zod -32602）", () => {
    expect(rejected(["a.md", ""])).toContain("heading must not be empty");
  });

  it("空 --search 查询拒", () => {
    expect(rejected(["a.md", "--search", ""])).toContain("--search requires a non-empty query");
  });

  it("heading 超码位上限拒（与 CONFIG.headingMaxChars 同源）", () => {
    const over = "字".repeat(CONFIG.headingMaxChars + 1);
    expect(rejected(["a.md", over])).toContain(`at most ${CONFIG.headingMaxChars} Unicode codepoints`);
  });

  it("query 超码位上限拒（与 CONFIG.searchQueryMaxChars 同源）", () => {
    const over = "q".repeat(CONFIG.searchQueryMaxChars + 1);
    expect(rejected(["a.md", "--search", over])).toContain(`at most ${CONFIG.searchQueryMaxChars} Unicode codepoints`);
  });
});

describe("parseIntStrict 不吃 Number() 的宽松面", () => {
  it("接受十进制整数（含负数与 0）", () => {
    expect(parseIntStrict("0")).toBe(0);
    expect(parseIntStrict("120")).toBe(120);
    expect(parseIntStrict("-5")).toBe(-5);
  });

  it("拒绝 Number() 会放过的写法", () => {
    for (const bad of ["0x10", " 12", "12 ", "1e3", "+5", "", "-", "1.0", "Infinity", "NaN"]) {
      expect(parseIntStrict(bad), `${JSON.stringify(bad)} should be rejected`).toBeNull();
    }
  });

  it("拒绝超出安全整数范围的值", () => {
    expect(parseIntStrict("9007199254740992")).toBeNull();
  });
});
