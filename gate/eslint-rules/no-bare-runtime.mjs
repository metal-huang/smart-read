/**
 * 洞 2 守门（2026-10-06）：tests/bench 里禁止裸 createSmartReadServer() / new Runtime()。
 * 裸构造会让 AccessPolicy 去读**执行机本人**的 ~/.smartread/config.json——那个人一旦照 README
 * 开了遥测，npm test / bench 期间就往真实 ~/.smartread/metrics/ 写 fixture 流量；白名单与
 * 首行开关同样会串进用例，破坏确定性。一律显式传 configPath（不存在的临时路径即可）。
 * 只套 tests/ 与 bench/（见 eslint.config.mjs）：src/index.ts 的生产裸构造是正当默认。
 */
export default {
  meta: {
    type: "problem",
    docs: { description: "测试/度量台建服务或 Runtime 必须显式传 configPath，隔离执行机家目录配置" },
    schema: [],
    messages: {
      bare: "洞 2 守门：{{what}} 必须显式给 configPath（如 new Runtime({ configPath: <不存在的临时路径> })）——裸构造会读执行机本人的 ~/.smartread/config.json，开了遥测就往真实家目录写测试流量。",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.name === "createSmartReadServer" && node.arguments.length === 0) {
          context.report({ node, messageId: "bare", data: { what: "createSmartReadServer()" } });
        }
      },
      NewExpression(node) {
        if (node.callee.name === "Runtime" && node.arguments.length === 0) {
          context.report({ node, messageId: "bare", data: { what: "new Runtime()" } });
        }
      },
    };
  },
};
