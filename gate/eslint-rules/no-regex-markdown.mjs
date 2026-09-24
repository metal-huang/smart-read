/**
 * 红线规则 R1：禁正则解析 Markdown 结构（AGENTS.md §2.3；门禁设计 §5 R1）。
 * 只扫 src——测试断言与 bench 造语料会正当地用正则。豁免必须带理由，由 check-runner 审计。
 */

/** 判定依据是"正则原文里出现了这些片段"，宁可漏报也不误伤：每条都对应 §2.3 列举的一类结构语法 */
const STRUCTURAL_NEEDLES = [
  ["#{1,6}", "标题井号数量词"],
  ["^#", "行首井号"],
  ["\\n\\n", "按空行切段"],
  ["^>", "行首引用符"],
  ["```", "代码围栏"],
  ["~~~", "代码围栏（波浪线式）"],
  ["^\\s*[-*+]\\s", "行首列表标记"],
];

function patternOf(node) {
  if (!node) return null;
  if (node.type === "Literal" && node.regex) return node.regex.pattern;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked ?? null;
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: { description: "禁止用正则解析 Markdown 结构，一律 remark-parse + mdast" },
    schema: [],
    messages: {
      structural: "疑似用正则解析 Markdown 结构（命中「{{ids}}」）。§2.3 要求一律走 remark-parse + mdast，行号取 node.position。",
    },
  },
  create(context) {
    const check = (node, pattern) => {
      if (typeof pattern !== "string") return;
      const hits = STRUCTURAL_NEEDLES.filter(([needle]) => pattern.includes(needle)).map(([, what]) => what);
      if (hits.length) context.report({ node, messageId: "structural", data: { ids: hits.join("、") } });
    };
    return {
      Literal(node) {
        if (node.regex) check(node, node.regex.pattern);
      },
      NewExpression(node) {
        if (node.callee.name === "RegExp") check(node, patternOf(node.arguments[0]));
      },
      CallExpression(node) {
        if (node.callee.name === "RegExp") check(node, patternOf(node.arguments[0]));
      },
    };
  },
};
