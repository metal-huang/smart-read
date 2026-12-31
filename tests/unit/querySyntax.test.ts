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
  it("field: 后为空", () => {
    expect(err("title:")).toMatch(/"title:" must be followed by a term/);
    expect(err("+body:")).toMatch(/"body:" must be followed by a term/);
  });
  it("只有排除词没有正词", () => {
    expect(err("-foo -bar")).toMatch(/every term is excluded/);
  });
});

describe("P2-2：独立 -/+ 当普通分隔词（不报错、不产生约束，保留旧两词搜索）", () => {
  it("`retry - timeout` 三个 token 都是普通词，usedSyntax=false", () => {
    const s = spec("retry - timeout");
    if (s.mode !== "terms") throw new Error("expected terms");
    expect(s.usedSyntax).toBe(false);
    expect(s.clauses).toEqual([
      { raw: "retry", required: false, excluded: false },
      { raw: "-", required: false, excluded: false },
      { raw: "timeout", required: false, excluded: false },
    ]);
  });
  it("独立 + 同样不报错", () => {
    const s = spec("+ word");
    if (s.mode !== "terms") throw new Error("expected terms");
    expect(s.usedSyntax).toBe(false);
    expect(s.clauses.map((c) => c.raw)).toEqual(["+", "word"]);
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

  it("深审绕过清单：嵌套量词传播 / 量化交替 / 空 pattern 全部 -32602（且不进入编译）", () => {
    // 这些都是「本身能编译成合法 RegExp」的写法——返回 ok:false 即证明在编译前就被拦截。
    const dangerous = [
      "((a+))+$",
      "(((a+)))+",
      "((a+))+",
      "(a|aa)+$",
      "(a|b|ab)+c",
      "(a|a)+",
      "(a|ab)+c",
      "(.*){2,}",
      "(.+)+",
      "(?:a+)+",
      "(a+?)+",
      "(a{1,3})+",
      "(\\w+\\s?)*$",
      "//",
      "//i",
    ];
    for (const p of dangerous) {
      const q = p.startsWith("/") ? p : `/${p}/`;
      const r = parseQuerySyntax(q);
      expect(r.ok, `期望 ${JSON.stringify(q)} 被拒`).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/catastrophic backtracking|must not be empty/);
    }
  });

  it("安全写法不误杀（无歧义分组/转义/字符类/无分组）", () => {
    for (const p of ["/INST\\w*/i", "/(?:abc)+/", "/^## /", "/usr-div.bin/", "/a+ b?/"]) {
      expect(spec(p).mode).toBe("regex");
    }
    // /usr/bin 尾部非合法 flag ⇒ 退回 term（不当正则）
    expect(spec("/usr/bin").mode).toBe("terms");
  });

  it("被拦 pattern 本身是合法 RegExp：证明拦截发生在编译前，而非编译失败", () => {
    for (const p of ["((a+))+$", "(a|aa)+$", "(.+)+", "(\\w+\\s?)*$", "(a+)\\1", ".*.*.*x", "\\w+\\w+\\w+x"]) {
      expect(() => new RegExp(p), `${p} 本应可编译`).not.toThrow();
      const r = parseQuerySyntax(`/${p}/`);
      expect(r.ok, `${p} 应在编译前被护栏拒绝`).toBe(false);
    }
  });

  it("编译失败 → 教学错误（不含堆栈）", () => {
    const e = err("/a(/i");
    expect(e).toMatch(/failed to compile/);
    expect(e).not.toMatch(/\n\s*at /);
  });
});

describe("正则模式：反向引用与相邻重叠无界量词护栏", () => {
  it("分组后空白与量词、以及不相交的实用模式均放行", () => {
    for (const p of [
      "/(a+) +/",
      "/foo.*bar/",
      "/^##\\s+\\w+/",
      "/\\S+\\s+/",
      "/[a-z]+\\d+/",
      "/[^,]+,+/",
      "/a+b+/",
      "/a+A+/",
      "/\\d{4}\\d{2}/",
      "/(\\w+)\\s+(\\w+)/",
      "/\\\\1/",
      "/[\\1]/",
    ]) {
      expect(spec(p).mode, `期望 ${p} 为合法正则`).toBe("regex");
    }
  });

  it("反向引用与相邻重叠无界量词在编译前被拒绝", () => {
    const rejected = [
      "/(a+)\\1/",
      "/(\\w+)-\\1/",
      "/(?<g>a)\\k<g>/",
      "/.*.*.*x/",
      "/\\w+\\w+\\w+x/",
      "/.+.+/",
      "/\\s+\\s+/",
      "/a+a+/",
      "/a+A+/i",
      "/\\d*\\d*/",
      "/[a-z]+[a-z]+/",
      "/[a-z]+[a-f]+/",
      "/\\d+\\w+/",
      "/.*?.*?x/",
      "/(ab)+(ab)+/",
    ];
    for (const q of rejected) {
      const r = parseQuerySyntax(q);
      expect(r.ok, `期望 ${JSON.stringify(q)} 被拒`).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/catastrophic backtracking/);
    }
  });
});
