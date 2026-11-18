/**
 * 查询语法解析单测（DESIGN 20261118 检索增强 §二/§三）。
 * 覆盖：token 分类（plain / -排除 / +必需 / field: / -field:）、转义与引号、
 * http 不误判字段、正则模式识别与四道护栏（长度/嵌套量词/编译/正常编译）、非法语法。
 */
import { describe, expect, it } from "vitest";
import { parseQuerySyntax } from "../../src/search/querySyntax.js";

const spec = (q: string) => {
  const r = parseQuerySyntax(q);
  if (!r.ok) throw new Error(`unexpected parse error for ${JSON.stringify(q)}: ${r.error}`);
  return r.spec;
};
const err = (q: string) => {
  const r = parseQuerySyntax(q);
  if (r.ok) throw new Error(`expected parse error for ${JSON.stringify(q)}`);
  return r.error;
};

describe("term 模式：token 分类", () => {
  it("无语法符号的普通查询 usedSyntax=false", () => {
    const s = spec("install package");
    expect(s.mode).toBe("terms");
    if (s.mode !== "terms") return;
    expect(s.usedSyntax).toBe(false);
    expect(s.clauses).toEqual([
      { raw: "install", required: false, excluded: false },
      { raw: "package", required: false, excluded: false },
    ]);
  });

  it("-词 排除、+词 必需，可混排", () => {
    const s = spec("+install -zebra read");
    if (s.mode !== "terms") return;
    expect(s.usedSyntax).toBe(true);
    expect(s.clauses).toEqual([
      { raw: "install", required: true, excluded: false },
      { raw: "zebra", required: false, excluded: true },
      { raw: "read", required: false, excluded: false },
    ]);
  });

  it("field:词 字段限定，-field: / +field: 组合", () => {
    const s = spec("title:install -body:zebra +tag:read");
    if (s.mode !== "terms") return;
    expect(s.clauses).toEqual([
      { raw: "install", field: "title", required: false, excluded: false },
      { raw: "zebra", field: "body", required: false, excluded: true },
      { raw: "read", field: "tag", required: true, excluded: false },
    ]);
  });

  it("http://x 里的 http 不当字段：整串保留为普通词", () => {
    const s = spec("http://x");
    if (s.mode !== "terms") return;
    expect(s.usedSyntax).toBe(false);
    expect(s.clauses).toEqual([{ raw: "http://x", required: false, excluded: false }]);
  });
});

describe("term 模式：转义与引号", () => {
  it("\\- \\+ \\: 还原为字面，且不触发 sigil", () => {
    const s = spec("\\-foo \\+bar title\\:baz");
    if (s.mode !== "terms") return;
    expect(s.clauses).toEqual([
      { raw: "-foo", required: false, excluded: false },
      { raw: "+bar", required: false, excluded: false },
      { raw: "title:baz", required: false, excluded: false },
    ]);
  });

  it("引号内不解析任何 sigil（field/+- 均不生效）", () => {
    const s = spec('"title:foo" "-bar"');
    if (s.mode !== "terms") return;
    expect(s.clauses).toEqual([
      { raw: "title:foo", required: false, excluded: false },
      { raw: "-bar", required: false, excluded: false },
    ]);
  });
});

describe("term 模式：非法语法 → 教学错误", () => {
  it("+ 或 - 后为空", () => {
    expect(err("+")).toMatch(/"\+" must be followed by a term/);
    expect(err("-")).toMatch(/"-" must be followed by a term/);
  });
  it("field: 后为空", () => {
    expect(err("title:")).toMatch(/"title:" must be followed by a term/);
    expect(err("+body:")).toMatch(/"body:" must be followed by a term/);
  });
  it("只有排除词没有正词", () => {
    expect(err("-foo -bar")).toMatch(/every term is excluded/);
  });
});

describe("正则模式：识别与护栏", () => {
  it("/pattern/flags 进入正则模式，flags 按子集编译", () => {
    const s = spec(" /ins.*ll/i ");
    expect(s.mode).toBe("regex");
    if (s.mode !== "regex") return;
    expect(s.pattern).toBe("ins.*ll");
    expect(s.regex.test("INSTALL")).toBe(true);
  });

  it("g/y 被忽略（编译成非全局，逐行 test 无状态）", () => {
    const s = spec("/a/gy");
    if (s.mode !== "regex") throw new Error("expected regex");
    expect(s.regex.global).toBe(false);
    expect(s.regex.sticky).toBe(false);
    expect(s.regex.test("a")).toBe(true);
    expect(s.regex.test("a")).toBe(true); // 第二次仍为 true（无 lastIndex 残留）
  });

  it("/usr/bin 不像合法 flags，退回 term 模式（不当正则误杀）", () => {
    const s = spec("/usr/bin");
    expect(s.mode).toBe("terms");
  });

  it("pattern 超 200 码点 → 教学错误", () => {
    expect(err(`/${"a".repeat(201)}/`)).toMatch(/code points; the limit is 200/);
  });

  it("嵌套量词 → 疑似灾难性回溯错误", () => {
    for (const p of ["/(a+)+/", "/(a*)*/", "/(a+)*/", "/(ab+c)+/"]) {
      expect(err(p)).toMatch(/catastrophic backtracking/);
    }
    // 安全的常见写法不误杀
    expect(spec("/(?:abc)+/").mode).toBe("regex");
  });

  it("编译失败 → 教学错误（不含堆栈）", () => {
    const e = err("/a(/i");
    expect(e).toMatch(/failed to compile/);
    expect(e).not.toMatch(/\n\s*at /);
  });
});
