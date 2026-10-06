/**
 * 红线规则 R2：零网络 + 零落盘持久化（AGENTS.md §2.2；门禁设计 §5 R2）。
 * 名单为 2026-09-24 G30⑤ 定下的最终版：八个 Node 内置模块 + 全局 fetch/WebSocket。
 * worker_threads 判为**不纳**（只涉并发）。node:sqlite 与全局 fetch 同属"不装包就能用"的口子。
 * 无豁免通道：命中只能改代码。
 *
 * 已知盲区（2026-10-06 门禁假绿面 §三-8 盘点 + 对抗复审增补）：
 * ① 别名形态 `const f = fetch; f()` —— 标识符换名后静态追不到；
 * ② `require(变量)` / `process.getBuiltinModule(变量)` —— 说明符取不到字面量时静默放过；
 * ③ 元编程绕行（`Reflect.get(globalThis, "fetch")`、`Proxy` 等）不在静态视野内。
 * 已拦（复审 P1-1/P2-1）：`process.getBuiltinModule("http")` 内置模块直取口、
 * 计算成员字面量 `globalThis["fetch"]()`。
 */
const BANNED_MODULES = new Set(["http", "https", "net", "tls", "dgram", "http2", "dns", "sqlite"]);
const BANNED_GLOBALS = new Set(["fetch", "WebSocket"]);
/** 挂全局对象的访问形态（globalThis.fetch / window.fetch），2026-10-06 补——此前只拦裸标识符 */
const GLOBAL_OBJECTS = new Set(["globalThis", "window"]);

const bare = (spec) => (typeof spec === "string" ? spec.replace(/^node:/, "").split("/")[0] : null);

/** 成员名取法：点号形态取 property.name，计算形态只认字符串字面量（`o["fetch"]`），其余放弃静态判定 */
const memberProp = (m) => (m.computed ? (m.property.type === "Literal" ? m.property.value : null) : m.property.name);

/**
 * 只有"用户代码自己声明的同名绑定"才算遮蔽。
 * 走到 global scope 就停：配了 globals.node/browser 时 `fetch` 就在 global 的变量表里，
 * 若把它当遮蔽，这条规则在最该生效的配置下反而永不报（no-exec 首跑实测踩过同一个坑）。
 */
function usesGlobalName(context, node, name) {
  for (let scope = context.sourceCode.getScope(node); scope && scope.type !== "global"; scope = scope.upper) {
    if (scope.variables.some((v) => v.name === name)) return false;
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
        if (callee.name === "require" && args.length)
          checkSpec(args[0], typeof args[0].value === "string" ? args[0].value : null);
        if (BANNED_GLOBALS.has(callee.name) && usesGlobalName(context, callee, callee.name)) {
          context.report({ node, messageId: "global", data: { name: callee.name } });
        }
        // globalThis.fetch("…") / window.fetch("…") / globalThis["fetch"](…)：成员形态挂全局对象（2026-10-06 补，
        // 计算成员字面量随对抗复审 P2-1 补），绕过裸标识符判定
        if (
          callee.type === "MemberExpression" &&
          GLOBAL_OBJECTS.has(callee.object.name) &&
          BANNED_GLOBALS.has(memberProp(callee))
        ) {
          context.report({ node, messageId: "global", data: { name: memberProp(callee) } });
        }
        // process.getBuiltinModule("http")：不走 import/require/import() 的内置模块直取口
        //（2026-10-06 对抗复审 P1-1，Node 22.3+/24 实机 SILENT-PASS 实证，一刀穿 R2/R5）
        if (
          callee.type === "MemberExpression" &&
          callee.object.name === "process" &&
          memberProp(callee) === "getBuiltinModule" &&
          args.length
        ) {
          checkSpec(node, typeof args[0].value === "string" ? args[0].value : null);
        }
      },
      // 动态 import() 在 ESTree 里是 ImportExpression，不是 CallExpression——
      // 首跑按 callee.type === "Import" 写，结果整条分支从没进过
      ImportExpression(node) {
        const src = node.source;
        if (src?.type === "Literal" && typeof src.value === "string") {
          checkSpec(src, src.value);
          return;
        }
        context.report({ node, messageId: "dynamic" });
      },
      NewExpression(node) {
        if (BANNED_GLOBALS.has(node.callee.name) && usesGlobalName(context, node.callee, node.callee.name)) {
          context.report({ node, messageId: "global", data: { name: node.callee.name } });
        }
        if (
          node.callee.type === "MemberExpression" &&
          GLOBAL_OBJECTS.has(node.callee.object.name) &&
          BANNED_GLOBALS.has(memberProp(node.callee))
        ) {
          context.report({ node, messageId: "global", data: { name: memberProp(node.callee) } });
        }
      },
    };
  },
};
