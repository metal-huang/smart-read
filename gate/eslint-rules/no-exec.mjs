/**
 * 红线规则 R5：禁任意代码执行与外部进程（门禁设计 §5 R5，G29 单列）。
 * 它是 R2/R3 的旁路：spawn 一个 curl 就出了网络，vm / new Function 能让静态扫描的结论作废。
 * repl 归本条（执行入口），不归 R2——此归类由本设计做出，未单独裁定，见 §8 放松轮那条。
 * 名单：child_process / vm / repl 三个内置模块 + eval / new Function 两种写法。无豁免通道。
 *
 * 已知盲区（2026-10-06 门禁假绿面 §三-8 盘点 + 对抗复审增补）：
 * ① `require(变量)` / `process.getBuiltinModule(变量)` —— 说明符取不到字面量时静默放过；
 * ② 别名形态 `const f = Function; f("…")`、`globalThis.eval("…")` 不判（标识符换名静态追不到）；
 * ③ 动态 import 的非字面量目标只报"不可判"，判不了它实际指向哪个模块。
 * 已拦（复审 P1-1）：`process.getBuiltinModule("child_process")` 内置模块直取口。
 */
const BANNED_MODULES = new Set(["child_process", "vm", "repl"]);

const bare = (spec) => (typeof spec === "string" ? spec.replace(/^node:/, "").split("/")[0] : null);

/** 成员名取法：点号形态取 property.name，计算形态只认字符串字面量，其余放弃静态判定 */
const memberProp = (m) => (m.computed ? (m.property.type === "Literal" ? m.property.value : null) : m.property.name);

export default {
  meta: {
    type: "problem",
    docs: { description: "禁止子进程、REPL、虚拟机与任意代码执行入口" },
    schema: [],
    messages: {
      module: "R5 禁任意执行/外部进程：不得使用内置模块 node:{{name}}。",
      eval: "R5 禁任意代码执行：不得使用 {{what}}。",
      dynamic: "R5：动态 import 的目标不是字面量，无法静态判定是否执行类模块——红线要求可核对，请写成字面量或删掉。",
    },
  },
  create(context) {
    const checkSpec = (node, spec) => {
      const name = bare(spec);
      if (name && BANNED_MODULES.has(name)) context.report({ node, messageId: "module", data: { name } });
    };
    /**
     * 只认"用户代码自己声明的绑定"为遮蔽。
     * 不能简单问"有没有叫这个名字的变量"——ESLint 的 global scope 里 `eval`/`Function`
     * 本来就是内建变量（首跑实测：global=[Array,Boolean,…,eval,…,Function,…]），
     * 那样写会让本条规则对 eval 与 new Function **永不触发**。
     */
    const localName = (node, name) => {
      for (let scope = context.sourceCode.getScope(node); scope && scope.type !== "global"; scope = scope.upper) {
        if (scope.variables.some((v) => v.name === name)) return true;
      }
      return false;
    };
    return {
      ImportDeclaration: (node) => checkSpec(node.source, node.source.value),
      ExportNamedDeclaration: (node) => node.source && checkSpec(node.source, node.source.value),
      CallExpression(node) {
        if (node.callee.name === "eval" && !localName(node, "eval")) {
          context.report({ node, messageId: "eval", data: { what: "eval()" } });
        }
        // 不带 new 的 Function("…") 与 new Function 同义（2026-10-06 补，原只拦 NewExpression）
        if (node.callee.name === "Function" && !localName(node, "Function")) {
          context.report({ node, messageId: "eval", data: { what: "Function()" } });
        }
        if (node.callee.name === "require" && node.arguments.length) {
          checkSpec(node.arguments[0], typeof node.arguments[0].value === "string" ? node.arguments[0].value : null);
        }
        // process.getBuiltinModule("child_process")：不走 import/require 的直取口（2026-10-06 对抗复审 P1-1）
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.name === "process" &&
          memberProp(node.callee) === "getBuiltinModule" &&
          node.arguments.length
        ) {
          checkSpec(node, typeof node.arguments[0].value === "string" ? node.arguments[0].value : null);
        }
      },
      // 动态 import() 是 ImportExpression 不是 CallExpression——await import("node:child_process") 曾直过
      ImportExpression(node) {
        const src = node.source;
        if (src?.type === "Literal" && typeof src.value === "string") {
          checkSpec(src, src.value);
          return;
        }
        context.report({ node, messageId: "dynamic" });
      },
      NewExpression(node) {
        if (node.callee.name === "Function" && !localName(node, "Function")) {
          context.report({ node, messageId: "eval", data: { what: "new Function()" } });
        }
      },
      MemberExpression(node) {
        if (node.object.name === "Function" && node.property.name === "constructor") {
          context.report({ node, messageId: "eval", data: { what: "Function.constructor" } });
        }
      },
    };
  },
};
