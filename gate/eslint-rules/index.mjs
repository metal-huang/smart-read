/**
 * 仓内红线 ESLint 插件（门禁设计 G30①：R1/R2/R5 的执行器）。
 * 零依赖、随仓发布为 dev 工具链的一部分；ESLint 10 下的挂法须在批 3 首跑实测。
 */
import noRegexMarkdown from "./no-regex-markdown.mjs";
import noNetwork from "./no-network.mjs";
import noExec from "./no-exec.mjs";
import noBareRuntime from "./no-bare-runtime.mjs";
import noArrayFromCodepoint from "./no-array-from-codepoint.mjs";

export default {
  meta: { name: "smart-read", version: "0.0.0" },
  rules: {
    "no-regex-markdown": noRegexMarkdown,
    "no-network": noNetwork,
    "no-exec": noExec,
    "no-bare-runtime": noBareRuntime,
    "no-array-from-codepoint": noArrayFromCodepoint,
  },
};
