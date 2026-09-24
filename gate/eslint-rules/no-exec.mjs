/**
 * 红线规则 R5：禁任意代码执行与外部进程（门禁设计 §5 R5，G29 单列）。
 * 它是 R2/R3 的旁路：spawn 一个 curl 就出了网络，vm / new Function 能让静态扫描的结论作废。
 * repl 归本条（执行入口），不归 R2——此归类由本设计做出，未单独裁定，见 §8 放松轮那条。
 * 名单：child_process / vm / repl 三个内置模块 + eval / new Function 两种写法。无豁免通道。
 */
const BANNED_MODULES = new Set(["child_process", "vm", "repl"]);

const bare = (spec) => (typeof spec === "string" ? spec.replace(/^node:/, "").split("/")[0] : null);

export default {
  meta: {
    type: "problem",
    docs: { description: "禁止子进程、REPL、虚拟机与任意代码执行入口" },
    schema: [],
    messages: {
      module: "R5 禁任意执行/外部进程：不得使用内置模块 node:{{name}}。",
      eval: "R5 禁任意代码执行：不得使用 {{what}}。",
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
        if (node.callee.name === "require" && node.arguments.length) {
          checkSpec(node.arguments[0], typeof node.arguments[0].value === "string" ? node.arguments[0].value : null);
        }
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
