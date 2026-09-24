/**
 * 红线规则 R2：零网络 + 零落盘持久化（AGENTS.md §2.2；门禁设计 §5 R2）。
 * 名单为 2026-09-24 G30⑤ 定下的最终版：八个 Node 内置模块 + 全局 fetch/WebSocket。
 * worker_threads 判为**不纳**（只涉并发）。node:sqlite 与全局 fetch 同属"不装包就能用"的口子。
 * 无豁免通道：命中只能改代码。
 */
const BANNED_MODULES = new Set(["http", "https", "net", "tls", "dgram", "http2", "dns", "sqlite"]);
const BANNED_GLOBALS = new Set(["fetch", "WebSocket"]);

const bare = (spec) => (typeof spec === "string" ? spec.replace(/^node:/, "").split("/")[0] : null);

/** 只在"这个名字没被本地声明遮蔽"时才算用到了全局——避免把局部变量 fetch 误判成内置 */
function usesGlobalName(context, node, name) {
  let scope = context.sourceCode.getScope(node);
  while (scope) {
    const found = scope.variables.find((v) => v.name === name);
    if (found) return false;
    if (scope.through.some((r) => r.identifier === node)) return true;
    scope = scope.upper;
  }
  return true;
}

export default {
  meta: {
    type: "problem",
    docs: { description: "禁止网络与落盘能力：Node 网络/内置数据库模块、全局 fetch/WebSocket、非字面量动态 import" },
    schema: [],
    messages: {
      module: "§2.2 零网络/零落盘：禁止使用内置模块 node:{{name}}。",
      global: "§2.2 零网络：禁止使用全局 {{name}}（不 import 也能用，正是「顺手写一下」的口子）。",
      dynamic: "动态 import 的目标不是字面量，无法静态判定是否网络/落盘模块——红线要求可核对，请写成字面量或删掉。",
    },
  },
  create(context) {
    const checkSpec = (node, spec) => {
      const name = bare(spec);
      if (name && BANNED_MODULES.has(name)) context.report({ node, messageId: "module", data: { name } });
    };
    return {
      ImportDeclaration: (node) => checkSpec(node.source, node.source.value),
      ExportNamedDeclaration: (node) => node.source && checkSpec(node.source, node.source.value),
      CallExpression(node) {
        const { callee, arguments: args } = node;
        if (callee.name === "require" && args.length) checkSpec(args[0], typeof args[0].value === "string" ? args[0].value : null);
        if (callee.type === "Import") {
          if (!args[0] || args[0].type !== "Literal" || typeof args[0].value !== "string") {
            context.report({ node, messageId: "dynamic" });
          } else {
            checkSpec(args[0], args[0].value);
          }
          return;
        }
        if (BANNED_GLOBALS.has(callee.name) && usesGlobalName(context, callee, callee.name)) {
          context.report({ node, messageId: "global", data: { name: callee.name } });
        }
      },
      NewExpression(node) {
        if (BANNED_GLOBALS.has(node.callee.name) && usesGlobalName(context, node.callee, node.callee.name)) {
          context.report({ node, messageId: "global", data: { name: node.callee.name } });
        }
      },
    };
  },
};
