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

  /**
   * `-o` 已移除（2026-11-16 用户拍板）：CLI 只写 stdout，存文件由调用方 shell 重定向。
   * 传 `-o` 现在是未知旗标 ⇒ 用法错误（退出 2），三个动作一致。
   */
  it("-o 已移除：三个动作上都是未知旗标", () => {
    expect(rejected(["a.md", "-o", "out.md"])).toContain("unknown option: -o");
    expect(rejected(["a.md", "h", "-o", "out.md"])).toContain("unknown option: -o");
    expect(rejected(["a.md", "--search", "q", "-o", "out.md"])).toContain("unknown option: -o");
  });

  it("-o= 形态同样按未知旗标拒（连等号也救不回来）", () => {
    expect(rejected(["a.md", "-o=out.md"])).toContain("unknown option: -o");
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

/**
 * 2026-11-14 审查返修：取值不看下一个 token 的形态，会把手滑变成静默错行为。
 * `--search --depth` 曾把字面量 "--depth" 当查询词。
 */
describe("旗标取值边界：下一个 token 是旗标时拒绝", () => {
  it("--search 后面跟已知旗标 ⇒ 拒绝，不把旗标当查询词", () => {
    const message = rejected(["a.md", "--search", "--depth"]);
    expect(message).toContain("--search requires a value");
    expect(message).toContain("--depth");
  });

  it("数值旗标后面跟已知旗标 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--line", "--depth"])).toContain("--line requires a value");
  });

  it("字符串旗标的下一个 token 以 - 开头 ⇒ 拒绝（漏值的典型形态）", () => {
    expect(rejected(["a.md", "--search", "-foo"])).toContain("--search requires a value");
    expect(rejected(["a.md", "--doc-version", "-x"])).toContain("--doc-version requires a value");
  });

  it('数值旗标放行负号形态，让范围检查报真原因（--content-offset -1 说"必须至少 0"）', () => {
    expect(rejected(["a.md", "--line", "1", "--content-offset", "-1"])).toContain(
      "--content-offset must be at least 0",
    );
  });

  it("--flag=value 是逃生门：值以 - 开头也能传", () => {
    expect(ok(["a.md", "--search=-foo"])).toMatchObject({ action: "search", query: "-foo" });
    expect(ok(["a.md", "--doc-version=-stamp"])).toMatchObject({ action: "outline", docVersion: "-stamp" });
  });

  it("--flag=value 同样支持数值与重复检测", () => {
    expect(ok(["a.md", "--line=42"])).toMatchObject({ action: "section", sectionLine: 42 });
    expect(rejected(["a.md", "--line=1", "--line", "2"])).toContain("duplicate option: --line");
    expect(rejected(["a.md", "--line=1", "--line=2"])).toContain("duplicate option: --line");
  });

  it("--flag=value 的值里允许再出现 =（stamp 与查询词都可能带）", () => {
    expect(ok(["a.md", "--search=a=b"])).toMatchObject({ query: "a=b" });
  });

  it("未知旗标的 = 形态同样拒", () => {
    expect(rejected(["a.md", "--nope=1"])).toContain("unknown option: --nope");
  });
});

/**
 * 2026-11-14 审查返修：FLAG_TO_KEY 原是对象字面量，`--__proto__`、`--constructor`、`--toString`
 * 会沿原型链被当成真旗标。改用 Map 后只认自己有的键。
 */
describe("原型链污染面：原型属性名不是旗标", () => {
  it("--__proto__ / --constructor / --toString / --hasOwnProperty 全部按未知旗标拒", () => {
    for (const bad of ["--__proto__", "--constructor", "--toString", "--hasOwnProperty", "--valueOf"]) {
      expect(rejected(["a.md", bad]), `${bad} should be rejected`).toContain(`unknown option: ${bad}`);
    }
  });

  it("裸 --proto 之类也不因原型而通过", () => {
    expect(rejected(["a.md", "--isPrototypeOf"])).toContain("unknown option: --isPrototypeOf");
  });
});

/** outline 续读旗标（2026-11-14 审查返修：stderr 曾印 CLI 没有的 --outline-from-line） */
describe("--outline-from-line 与 --doc-version", () => {
  it("--outline-from-line 单独给 ⇒ 仍是 outline 动作（但缺戳被拒，见下方 P2-B 用例）", () => {
    // 动作判定先于成对约束：游标单独出现时动作是 outline，不是 section。
    // 成对约束随后把它按用法错误拒——两条各管一件事，这里钉的是动作判定那一半。
    expect(rejected(["a.md", "--outline-from-line", "50"])).toContain("--outline-from-line requires --doc-version");
  });

  it("与 --doc-version 同给 ⇒ 两个值都带（MCP 的续读契约要求同给）", () => {
    expect(ok(["a.md", "--outline-from-line", "50", "--doc-version", "abc123"])).toEqual({
      action: "outline",
      path: "a.md",
      outlineFromLine: 50,
      docVersion: "abc123",
    });
  });

  it("--outline-from-line 0 拒（zod 是 min 1）", () => {
    expect(rejected(["a.md", "--outline-from-line", "0"])).toContain("--outline-from-line must be at least 1");
  });

  it("--doc-version 不属于 section / search 动作", () => {
    expect(rejected(["a.md", "--line", "3", "--doc-version", "x"])).toContain(
      "--doc-version does not apply to the section action",
    );
    expect(rejected(["a.md", "--search", "q", "--doc-version", "x"])).toContain(
      "--doc-version does not apply to the search action",
    );
  });

  it("--outline-from-line 不属于 section / search 动作", () => {
    expect(rejected(["a.md", "--line", "3", "--outline-from-line", "9"])).toContain(
      "--outline-from-line does not apply to the section action",
    );
  });

  it("--depth 不属于 outline 动作（含带续读游标的情形）", () => {
    expect(rejected(["a.md", "--outline-from-line", "9", "--depth", "1"])).toContain(
      "--depth does not apply to the outline action",
    );
  });

  /**
   * P2-B（2026-11-14 审查返修）：与 MCP 的 zod refine 等价。
   * MCP 侧缺戳是 -32602 用法错误；CLI 直调 handler 绕过 zod 后曾落进 router 的「戳不符」
   * 分支、被当成业务失败（退出码 1），文案还错误归因成"戳与当前版本不符"。
   */
  it("--outline-from-line 缺 --doc-version ⇒ 按用法错误拒（等价 MCP 的 refine）", () => {
    const message = rejected(["a.md", "--outline-from-line", "50"]);
    expect(message).toContain("--outline-from-line requires --doc-version");
    expect(message).toContain("torn across file versions");
  });

  it("--outline-from-line 带 --doc-version ⇒ 通过（成对给是合法形态）", () => {
    expect(ok(["a.md", "--outline-from-line", "50", "--doc-version", "abc123"])).toMatchObject({
      outlineFromLine: 50,
      docVersion: "abc123",
    });
  });

  it("只给 --doc-version 不给游标 ⇒ 通过（首页不需要戳，多给无害）", () => {
    expect(ok(["a.md", "--doc-version", "abc123"])).toEqual({
      action: "outline",
      path: "a.md",
      docVersion: "abc123",
    });
  });

  /**
   * P1（2026-11-16 跨模型审查）：空串 `doc_version` 与 MCP 的 `z.string().min(1)` 等价。
   * MCP 对空串一律 -32602，**与是否续读无关**。
   */
  it("--doc-version= 空串 ⇒ 用法错误（不续读也拒，MCP 同档）", () => {
    const message = rejected(["a.md", "--doc-version="]);
    expect(message).toContain("--doc-version must not be empty");
  });

  it("--outline-from-line 与空 --doc-version= ⇒ 报「不能为空」，不是报「缺戳」", () => {
    // 两者都是用法错误（退出码 2），但归因不同：给了空值是"空"，压根没给是"缺"。
    // 空值先判——它更具体，也避免落进 router 的戳比对被误报成"戳不符"。
    const message = rejected(["a.md", "--outline-from-line", "2", "--doc-version="]);
    expect(message).toContain("--doc-version must not be empty");
    expect(message).not.toContain("requires --doc-version");
  });

  it("--doc-version 非空但只有空白 ⇒ 通过解析层（MCP 的 min(1) 也只管长度）", () => {
    expect(ok(["a.md", "--doc-version", " "])).toMatchObject({ docVersion: " " });
  });
});

/** 布尔开关 --case-sensitive（2026-11-16） */
describe("--case-sensitive 布尔开关", () => {
  it("裸 --case-sensitive ⇒ search 且 caseSensitive=true", () => {
    expect(ok(["a.md", "--search", "q", "--case-sensitive"])).toEqual({
      action: "search",
      path: "a.md",
      query: "q",
      caseSensitive: true,
    });
  });

  it("--case-sensitive=false 显式关闭 ⇒ caseSensitive=false", () => {
    expect(ok(["a.md", "--search", "q", "--case-sensitive=false"])).toMatchObject({ caseSensitive: false });
  });

  it("布尔开关不消费下一个 token：后跟 --limit 5 各自生效", () => {
    expect(ok(["a.md", "--search", "q", "--case-sensitive", "--limit", "5"])).toMatchObject({
      caseSensitive: true,
      limit: 5,
    });
  });

  it("取值非 true/false ⇒ 拒绝并点名 boolean", () => {
    expect(rejected(["a.md", "--search", "q", "--case-sensitive=maybe"])).toContain("boolean flag");
  });

  it("重复旗标 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--search", "q", "--case-sensitive", "--case-sensitive"])).toContain(
      "duplicate option: --case-sensitive",
    );
  });

  it("不属于 outline / section 动作 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--case-sensitive"])).toContain("--case-sensitive does not apply to the outline action");
    expect(rejected(["a.md", "--line", "3", "--case-sensitive"])).toContain(
      "--case-sensitive does not apply to the section action",
    );
  });
});

/** 布尔开关 --frontmatter-raw（2026-11-16，对应 MCP 的 frontmatter_raw） */
describe("--frontmatter-raw 布尔开关", () => {
  it("裸 --frontmatter-raw ⇒ outline 且 frontmatterRaw=true", () => {
    expect(ok(["a.md", "--frontmatter-raw"])).toEqual({
      action: "outline",
      path: "a.md",
      frontmatterRaw: true,
    });
  });

  it("--frontmatter-raw=false 显式关闭 ⇒ frontmatterRaw=false", () => {
    expect(ok(["a.md", "--frontmatter-raw=false"])).toMatchObject({ frontmatterRaw: false });
  });

  it("布尔开关不消费下一个 token：与 --outline-from-line/--doc-version 各自生效", () => {
    expect(ok(["a.md", "--frontmatter-raw", "--outline-from-line", "50", "--doc-version", "abc123"])).toMatchObject({
      outlineFromLine: 50,
      docVersion: "abc123",
      frontmatterRaw: true,
    });
  });

  it("取值非 true/false ⇒ 拒绝并点名 boolean", () => {
    expect(rejected(["a.md", "--frontmatter-raw=maybe"])).toContain("boolean flag");
  });

  it("重复旗标 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--frontmatter-raw", "--frontmatter-raw"])).toContain(
      "duplicate option: --frontmatter-raw",
    );
  });

  it("不属于 section / search 动作 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--line", "3", "--frontmatter-raw"])).toContain(
      "--frontmatter-raw does not apply to the section action",
    );
    expect(rejected(["a.md", "--search", "q", "--frontmatter-raw"])).toContain(
      "--frontmatter-raw does not apply to the search action",
    );
  });
});

/** 布尔开关 --include-hints（2026-11-18，对齐 MCP 的 outline include_hints） */
describe("--include-hints 布尔开关", () => {
  it("裸 --include-hints ⇒ outline 且 includeHints=true", () => {
    expect(ok(["a.md", "--include-hints"])).toEqual({
      action: "outline",
      path: "a.md",
      includeHints: true,
    });
  });

  it("--include-hints=false 显式关闭 ⇒ includeHints=false", () => {
    expect(ok(["a.md", "--include-hints=false"])).toMatchObject({ includeHints: false });
  });

  it("布尔开关不消费下一个 token：与 --frontmatter-raw 各自生效", () => {
    expect(ok(["a.md", "--include-hints", "--frontmatter-raw"])).toMatchObject({
      includeHints: true,
      frontmatterRaw: true,
    });
  });

  it("取值非 true/false ⇒ 拒绝并点名 boolean", () => {
    expect(rejected(["a.md", "--include-hints=maybe"])).toContain("boolean flag");
  });

  it("重复旗标 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--include-hints", "--include-hints"])).toContain("duplicate option: --include-hints");
  });

  it("不属于 section / search 动作 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--line", "3", "--include-hints"])).toContain(
      "--include-hints does not apply to the section action",
    );
    expect(rejected(["a.md", "--search", "q", "--include-hints"])).toContain(
      "--include-hints does not apply to the search action",
    );
  });
});

/** 取值旗标 --rank（2026-11-18，对齐 MCP 的 search rank 严格枚举） */
describe("--rank 取值旗标", () => {
  it("--rank bm25 / --rank structure 均合法，落到 search.rank", () => {
    expect(ok(["a.md", "--search", "q", "--rank", "bm25"])).toEqual({
      action: "search",
      path: "a.md",
      query: "q",
      rank: "bm25",
    });
    expect(ok(["a.md", "--search", "q", "--rank", "structure"])).toMatchObject({ rank: "structure" });
  });

  it("缺省不写 rank 字段（MCP 默认 bm25）", () => {
    expect(ok(["a.md", "--search", "q"])).not.toHaveProperty("rank");
  });

  it("非法取值 ⇒ 用法错误，错误文案印出 --rank 与允许值", () => {
    const message = rejected(["a.md", "--search", "q", "--rank", "tfidf"]);
    expect(message).toContain("--rank must be one of bm25, structure");
    expect(message).toContain("tfidf");
  });

  it("--rank 缺值 ⇒ 用法错误（下一个 token 是旗标时点名缺值）", () => {
    expect(rejected(["a.md", "--search", "q", "--rank"])).toContain("--rank requires a value");
    expect(rejected(["a.md", "--search", "q", "--rank", "--limit"])).toContain("--rank requires a value");
  });

  it("--rank=value 形态同样支持，非法值同样拒", () => {
    expect(ok(["a.md", "--search", "q", "--rank=structure"])).toMatchObject({ rank: "structure" });
    expect(rejected(["a.md", "--search", "q", "--rank=bogus"])).toContain("--rank must be one of bm25, structure");
  });

  it("重复旗标 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--search", "q", "--rank", "bm25", "--rank", "structure"])).toContain(
      "duplicate option: --rank",
    );
  });

  it("不属于 outline / section 动作 ⇒ 拒绝", () => {
    expect(rejected(["a.md", "--rank", "bm25"])).toContain("--rank does not apply to the outline action");
    expect(rejected(["a.md", "--line", "3", "--rank", "bm25"])).toContain(
      "--rank does not apply to the section action",
    );
  });
});
