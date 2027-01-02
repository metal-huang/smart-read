/**
 * 窄规则：禁止在 src/ 里用 `Array.from(x).length`（含二参 mapFn）测码位长度，
 * 或用单参 `Array.from(x).slice(0, n).join("")` / `` join(``) `` 重复手写按码位前缀截断。
 * 统一走 `src/util/text/codePoints.ts`（`cpLength` / `cpExceeds` / `takeChars`），
 * 零中间数组分配，也不让各模块各自造一份副本。
 * 合法用例（如 `Array.from(map.values())`、`Array.from({ length: n }, fn)`、逐字符索引的
 * `const chars = Array.from(str)`、带内容变换的 `Array.from(str, fn).slice(0, n).join("")`、
 * 以及非前缀切片 `Array.from(s).slice(1, n).join("")` / `slice(-3)`）均不误伤；
 * 对集合测长请直接用 `.size`，故 `Array.from(setVar).length` 有意拦截。
 */
const isArrayFromCall = (node, allowMapFn) =>
  node?.type === "CallExpression" &&
  node.callee?.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object?.type === "Identifier" &&
  node.callee.object.name === "Array" &&
  node.callee.property?.type === "Identifier" &&
  node.callee.property.name === "from" &&
  (node.arguments.length === 1 || (allowMapFn && node.arguments.length === 2)) &&
  node.arguments[0]?.type !== "ObjectExpression";

const isMemberNamed = (node, name) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.property?.type === "Identifier" &&
  node.property.name === name;

const isEmptyStringArg = (arg) =>
  (arg?.type === "Literal" && arg.value === "") ||
  (arg?.type === "TemplateLiteral" && arg.expressions.length === 0 && arg.quasis[0]?.value?.cooked === "");

const isPrefixSlice = (sliceCall) => {
  if (sliceCall?.type !== "CallExpression" || !isMemberNamed(sliceCall.callee, "slice")) return false;
  if (sliceCall.arguments.length !== 1 && sliceCall.arguments.length !== 2) return false;
  const first = sliceCall.arguments[0];
  return first?.type === "Literal" && first.value === 0;
};

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "窄规则：禁止在 src/ 中用 Array.from(x).length 或单参 Array.from(x).slice(0, n).join('') 替代码位原语",
    },
    schema: [],
    messages: {
      length:
        "不要用 Array.from(x).length 数码位或测长：请改用 src/util/text/codePoints.ts 的 cpLength / cpExceeds（集合请用 .size）。",
      sliceJoin:
        '不要手写 Array.from(x).slice(0, n).join("") 按码位前缀截断：请改用 src/util/text/codePoints.ts 的 takeChars。',
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (isMemberNamed(node, "length") && isArrayFromCall(node.object, true)) {
          context.report({ node, messageId: "length" });
        }
      },
      CallExpression(node) {
        if (!isMemberNamed(node.callee, "join")) return;
        if (node.arguments.length !== 1 || !isEmptyStringArg(node.arguments[0])) return;
        const sliceCall = node.callee.object;
        if (!isPrefixSlice(sliceCall)) return;
        // 仅单参 Array.from(x) 与 takeChars 语义等价；带 mapFn 的切片存在字符变换，不建议改用 takeChars
        if (isArrayFromCall(sliceCall.callee.object, false)) {
          context.report({ node, messageId: "sliceJoin" });
        }
      },
    };
  },
};
