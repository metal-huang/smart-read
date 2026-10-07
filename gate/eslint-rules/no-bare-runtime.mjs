/**
 * 缺陷 2 守门（2026-10-06）：tests/bench 里禁止裸 createSmartReadServer() / new Runtime()。
 * 裸构造会让 AccessPolicy 去读**执行机本人**的 ~/.smartread/config.json——那个人一旦照 README
 * 开了遥测，npm test / bench 期间就往真实 ~/.smartread/metrics/ 写 fixture 流量；白名单与
 * 首行开关同样会串进用例，破坏确定性。一律显式传 configPath（不存在的临时路径即可）。
 * 只套 tests/ 与 bench/（见 eslint.config.mjs）：src/index.ts 的生产裸构造是正当默认。
 *
 * 判定口径（2026-10-06 对抗复审 P2-1 收紧）：不是"有没有参数"而是"configPath 键在不在"——
 * `new Runtime({})` / `new Runtime({ metricsSink })` 照样读家目录，同属违规。
 * 静态分析只查字面量形态：实参是对象字面量且**无 configPath 键、无展开符**才报；
 * 传入变量/展开（`createSmartReadServer(rt)`、`new Runtime({...opts})`）静态判不了，放行——
 * 本条是绊线不是证明，别为它上全程序分析。
 */
const hasConfigPath = (obj) =>
  obj.properties.some(
    (p) =>
      (p.type === "Property" &&
        ((p.key.type === "Identifier" && p.key.name === "configPath") ||
          (p.key.type === "Literal" && p.key.value === "configPath"))) ||
      p.type === "SpreadElement",
  );

export default {
  meta: {
    type: "problem",
    docs: { description: "测试/度量台建服务或 Runtime 必须显式传 configPath，隔离执行机家目录配置" },
    schema: [],
    messages: {
      bare: "缺陷 2 守门：{{what}} 必须显式给 configPath（如 new Runtime({ configPath: <不存在的临时路径> })）——缺它会读执行机本人的 ~/.smartread/config.json，开了遥测就往真实家目录写测试流量。",
    },
  },
  create(context) {
    const check = (node, what, args) => {
      if (args.length === 0) {
        context.report({ node, messageId: "bare", data: { what } });
        return;
      }
      const first = args[0];
      if (first.type === "ObjectExpression" && !hasConfigPath(first)) {
        context.report({ node, messageId: "bare", data: { what } });
      }
    };
    return {
      CallExpression(node) {
        if (node.callee.name === "createSmartReadServer") check(node, "createSmartReadServer()", node.arguments);
      },
      NewExpression(node) {
        if (node.callee.name === "Runtime") check(node, "new Runtime()", node.arguments);
      },
    };
  },
};
