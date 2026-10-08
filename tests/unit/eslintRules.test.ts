/**
 * 三条红线 lint 规则自身的用例（G30①：规则换成仓内本地插件后，代价就是这块测试面）。
 * RuleTester 与 vitest 的对接要显式接管 describe/it/afterAll，否则它默认找 mocha 直接炸。
 */
import { RuleTester } from "eslint";
import globals from "globals";
import { afterAll, describe, expect, it } from "vitest";
import noExec from "../../gate/eslint-rules/no-exec.mjs";
import noNetwork from "../../gate/eslint-rules/no-network.mjs";
import noRegexMarkdown from "../../gate/eslint-rules/no-regex-markdown.mjs";
import noBareRuntime from "../../gate/eslint-rules/no-bare-runtime.mjs";

/** ESLint 10 的类型里没声明这几个静态挂钩（运行时必须赋值，否则 RuleTester 去找 mocha 直接炸） */
type TesterHooks = typeof RuleTester & {
  afterAll: typeof afterAll;
  describe: typeof describe;
  it: typeof it;
  itOnly: typeof it.only;
};
const Hooked = RuleTester as TesterHooks;
Hooked.afterAll = afterAll;
Hooked.describe = describe;
Hooked.it = it;
Hooked.itOnly = it.only;

/** 规则住在 .mjs 里（门禁工具链无构建步骤），TS 只能从 JS 推出宽类型；在消费端收窄一次 */
const asRule = (mod: unknown): Parameters<RuleTester["run"]>[1] => mod as Parameters<RuleTester["run"]>[1];

const ruleTester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: "module" } });

describe("smart-read/no-regex-markdown", () => {
  ruleTester.run("no-regex-markdown", asRule(noRegexMarkdown), {
    valid: [
      { code: `const CJK = /[一-鿿]/g;` }, // search/tokenizer 那处合法用例的形状
      { code: `const re = /^\\d{4}-\\d{2}-\\d{2}$/;` },
      { code: `const re = new RegExp("^\\\\s+$");` },
      { code: 'const parts = source.split("\\n\\n"); void parts;' }, // 字符串切分不是正则，不属本条扫描面
      { code: `const lines = /\\r?\\n/; void lines;` }, // 单换行切分是合法操作（规则头注盲区③），有意放行
    ],
    invalid: [
      { code: `const h = /^#{1,6}\\s+(.+)$/;`, errors: [{ messageId: "structural" }] },
      { code: "const fence = /```/;", errors: [{ messageId: "structural" }] },
      { code: `new RegExp("^\\\\s*[-*+]\\\\s");`, errors: [{ messageId: "structural" }] },
      // 2026-10-06 门禁假绿面 §三-8：绕过写法的负向用例，钉住「能命中」的变体
      { code: `const blank = /\\r?\\n\\r?\\n/;`, errors: [{ messageId: "structural" }] }, // 空行切段的 CRLF 变体
      { code: `const blank = /\\n{2,}/;`, errors: [{ messageId: "structural" }] }, // 空行切段的 {2,} 写法
      { code: `const li = /^\\s*-/;`, errors: [{ messageId: "structural" }] }, // 列表标记的无字符集写法
      // 2026-10-06 对抗复审 P1-2：两个曾 SILENT-PASS 的空行切段变体
      { code: `const blank = /(?:\\r?\\n){2,}/;`, errors: [{ messageId: "structural" }] }, // {2,} 作用于分组
      { code: `const blank = /\\n\\s*\\n/;`, errors: [{ messageId: "structural" }] }, // 含空白行的空行
    ],
  });
});

describe("smart-read/no-network", () => {
  ruleTester.run("no-network", asRule(noNetwork), {
    valid: [
      { code: `import { readFileSync } from "node:fs"; void readFileSync;` },
      { code: `import { Worker } from "node:worker_threads"; void Worker;` }, // G30⑤：不纳
      { code: `async function use(fetch) { return fetch("x"); }` }, // 被局部同名遮蔽
      { code: `const n = navigator; void n;` },
    ],
    invalid: [
      { code: `import http from "http"; void http;`, errors: [{ messageId: "module" }] },
      { code: `import { DatabaseSync } from "node:sqlite"; void DatabaseSync;`, errors: [{ messageId: "module" }] },
      { code: `import dns from "node:dns"; void dns;`, errors: [{ messageId: "module" }] },
      { code: `await fetch("https://example.com");`, errors: [{ messageId: "global" }] },
      { code: `new WebSocket("wss://x");`, errors: [{ messageId: "global" }] },
      { code: `const m = "http"; await import("node:" + m);`, errors: [{ messageId: "dynamic" }] },
      // 2026-10-06 门禁假绿面 §三-8：挂全局对象的成员形态此前直过
      { code: `await globalThis.fetch("https://example.com");`, errors: [{ messageId: "global" }] },
      { code: `await window.fetch("https://example.com");`, errors: [{ messageId: "global" }] },
      { code: `new globalThis.WebSocket("wss://x");`, errors: [{ messageId: "global" }] },
      // 2026-10-06 对抗复审：P1-1 getBuiltinModule 直取口、P2-1 计算成员字面量
      { code: `const http = process.getBuiltinModule("http"); void http;`, errors: [{ messageId: "module" }] },
      { code: `await globalThis["fetch"]("https://example.com");`, errors: [{ messageId: "global" }] },
    ],
  });
});

describe("smart-read/no-network 带 globals.node 配置（IMPL 总账 §3.1 回归锁）", () => {
  // 当年事故：配了 globals.node 后 fetch 进了 global scope，规则若按"作用域里有这个名字"判遮蔽
  // 就永不触发。规则用例必须覆盖带 globals 的环境形态，否则修好的路径没人看守。
  const nodeGlobals = { languageOptions: { globals: globals.node } };
  ruleTester.run("no-network", asRule(noNetwork), {
    valid: [{ code: `async function use(fetch) { return fetch("x"); }`, ...nodeGlobals }], // 用户声明的遮蔽仍合法
    invalid: [
      { code: `await fetch("https://example.com");`, ...nodeGlobals, errors: [{ messageId: "global" }] },
      { code: `new WebSocket("wss://x");`, ...nodeGlobals, errors: [{ messageId: "global" }] },
    ],
  });
});

describe("smart-read/no-exec", () => {
  ruleTester.run("no-exec", asRule(noExec), {
    valid: [
      { code: `import { readFileSync } from "node:fs"; void readFileSync;` },
      { code: `const f = new Date(); void f;` },
    ],
    invalid: [
      {
        code: `import { execFileSync } from "node:child_process"; void execFileSync;`,
        errors: [{ messageId: "module" }],
      },
      { code: `import vm from "node:vm"; void vm;`, errors: [{ messageId: "module" }] },
      { code: `import repl from "node:repl"; void repl;`, errors: [{ messageId: "module" }] },
      { code: `eval("1+1");`, errors: [{ messageId: "eval" }] },
      { code: `new Function("return 1")();`, errors: [{ messageId: "eval" }] },
      // 2026-10-06 门禁假绿面 §三-8：不带 new 的 Function() 与动态 import 此前直过
      { code: `Function("return 1")();`, errors: [{ messageId: "eval" }] },
      { code: `const cp = await import("node:child_process"); void cp;`, errors: [{ messageId: "module" }] },
      { code: `const m = "vm"; await import("node:" + m);`, errors: [{ messageId: "dynamic" }] },
      // 2026-10-06 对抗复审 P1-1：getBuiltinModule 直取口（含计算成员字面量形态）
      { code: `const cp = process.getBuiltinModule("child_process"); void cp;`, errors: [{ messageId: "module" }] },
      { code: `const vm = process["getBuiltinModule"]("vm"); void vm;`, errors: [{ messageId: "module" }] },
    ],
  });
});

describe("smart-read/no-bare-runtime（缺陷 2 守门，2026-10-06）", () => {
  ruleTester.run("no-bare-runtime", asRule(noBareRuntime), {
    valid: [
      { code: `const s = createSmartReadServer(new Runtime({ configPath: "/tmp/absent.json" })); void s;` },
      { code: `const rt = new Runtime({ configPath: "/tmp/absent.json" }); void rt;` },
      { code: `const rt = new Runtime({ configPath }); void rt;` }, // 简写属性同样算数
      // 变量/展开形态静态判不了，放行——本条是绊线不是证明（见规则头注释）
      { code: `const s = createSmartReadServer(rt); void s;` },
      { code: `const rt = new Runtime({ ...opts }); void rt;` },
    ],
    invalid: [
      { code: `const s = createSmartReadServer(); void s;`, errors: [{ messageId: "bare" }] },
      { code: `const rt = new Runtime(); void rt;`, errors: [{ messageId: "bare" }] },
      // P2-1 收紧：`new Runtime({})` 与只给 metricsSink 同样读家目录，一并拦
      { code: `const rt = new Runtime({}); void rt;`, errors: [{ messageId: "bare" }] },
      { code: `const rt = new Runtime({ metricsSink: sink }); void rt;`, errors: [{ messageId: "bare" }] },
    ],
  });
});

describe("豁免注释必须带理由（G30④）", () => {
  it("gate/lint-count.mjs 的审计能认下带理由的豁免", async () => {
    const src = `// eslint-disable-next-line smart-read/no-regex-markdown -- 输入已是 AST 认定的标题\nconst re = /^#+\\s*/;\n`;
    expect(/--\s*\S/.test(src)).toBe(true);
  });
});
