/**
 * 红线检查 R3：运行时依赖白名单（门禁设计 §5 R3，2026-09-24 G30② 由黑名单翻为白名单）。
 * 判据只有一条——package.json 的 dependencies 必须全部落在名单内；多一个即红。
 * 放行的动作是往名单里加一行，那一行本身就是 AGENTS.md §2.7 要求的裁定留痕，无需例外配置文件。
 * 不扫锁定树（MCP SDK 自带 express/cors/hono 等 15+ 网络栈，扫了永久红）；不查开发依赖（G28）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** 2026-09-24 现测的 6 个运行时直接依赖。M2.5 裁定 23（摘掉精确 token 计量）落地后应缩到 5 个：删 js-tiktoken。 */
const ALLOWED = new Set([
  "@modelcontextprotocol/sdk",
  "js-tiktoken",
  "remark-frontmatter",
  "remark-parse",
  "unified",
  "zod",
]);

/** 可选参数：被测 package.json 的路径（默认仓库根）。测试注入非法依赖时用得上，免得动真文件。 */
const target = process.argv[2] ? pathToFileURL(resolve(process.argv[2])) : new URL("../package.json", import.meta.url);
const { dependencies = {} } = JSON.parse(readFileSync(target, "utf8"));
const extra = Object.keys(dependencies).filter((name) => !ALLOWED.has(name));
const missing = [...ALLOWED].filter((name) => !(name in dependencies));

if (extra.length) {
  console.error(`R3 依赖白名单：出现名单外的运行时依赖 ${extra.join(", ")}`);
  console.error("新增运行时依赖须先在 DESIGN 补裁定（AGENTS.md §2.7），再把它加进 gate/deps-allowlist.mjs 的名单。");
  process.exit(1);
}
// 名单里空着的项同样要报——否则摘掉一个依赖后，下一个偷偷塞回同名包也不会被察觉
if (missing.length) {
  console.error(`R3 依赖白名单：名单里有 ${missing.join(", ")} 但 package.json 已无此依赖——请同步删掉名单条目。`);
  process.exit(1);
}
console.log(`R3 依赖白名单：${Object.keys(dependencies).length} 个运行时依赖全部在册 ✓`);
