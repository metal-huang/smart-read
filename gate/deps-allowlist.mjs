/**
 * 红线检查 R3：运行时依赖白名单（门禁设计 §5 R3，2026-09-24 G30② 由黑名单翻为白名单）。
 * 2026-10-12 发布物单文件 bundle 落地（DESIGN 发布物单文件bundle）：原 5 个运行时依赖
 * 打进产物并迁 devDependencies，dependencies 清空。白名单语义改两态：
 *   ① dependencies 里出现的每个名字必须在册带裁定（防偷塞运行时依赖——不变）；
 *   ② 在册而 dependencies 未声明的包已打进产物，属合法形态（旧「missing 即红」废止）；
 *      dependencies 保持空对象是 bundle 时代的常态。
 * 名单条目必须带裁定留痕（2026-10-06，门禁假绿面 §三-9）：每个名字记 { name, ruling }，
 * ruling 指向放行它的裁定——当初 R3 拍的是"例外须写理由 + 指向裁定编号"，裸 Set 里加一行
 * 机器审不出"这行是谁依据哪条裁定加的"（将来 v2 本地语义模型回归时这个区别就值钱）。
 * 不扫锁定树（MCP SDK 自带 express/cors/hono 等 15+ 网络栈，扫了永久红）；不查开发依赖（G28）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** 2026-09-24 G30② 白名单首版 6 个；裁定 23（2026-09-24 摘掉精确 token 计量）后 js-tiktoken 删除，缩到 5 个 */
const ALLOWED = [
  { name: "@modelcontextprotocol/sdk", ruling: "M1 骨架设计（2026-09-14）：MCP 协议栈本体" },
  { name: "remark-frontmatter", ruling: "M2.5 DESIGN §6.1 D3 依赖裁定（2026-09-22 开发者追认）" },
  { name: "remark-parse", ruling: "AGENTS.md §2.3：Markdown 结构解析唯一通道（remark-parse + mdast）" },
  { name: "unified", ruling: "AGENTS.md §2.3 同条：remark 生态底座，随 remark-parse 一体" },
  { name: "zod", ruling: "M1 骨架设计（2026-09-14）：工具入参 schema 校验" },
];

/** ruling 必须含可追溯的引用标记（日期 / 裁定编号 / 章节号），空泛一句话不算留痕（2026-10-06 复审 P2-5） */
const RULING_REF = /(?:\d{4}-\d{2}-\d{2}|裁定\s*\d+|§)/;
const malformed = ALLOWED.filter(
  (e) =>
    !e || typeof e.name !== "string" || typeof e.ruling !== "string" || !e.ruling.trim() || !RULING_REF.test(e.ruling),
);
if (malformed.length) {
  console.error(
    `R3 依赖白名单：${malformed.length} 个条目缺 name/ruling 或 ruling 无引用标记（日期、裁定编号、§章节）。` +
      `放行动作必须写明依据哪条裁定（AGENTS.md §2.7）。`,
  );
  process.exit(1);
}
const NAMES = new Set(ALLOWED.map((e) => e.name));

/** 可选参数：被测 package.json 的路径（默认仓库根）。测试注入非法依赖时用得上，免得动真文件。 */
const target = process.argv[2] ? pathToFileURL(resolve(process.argv[2])) : new URL("../package.json", import.meta.url);
const { dependencies = {} } = JSON.parse(readFileSync(target, "utf8"));
const extra = Object.keys(dependencies).filter((name) => !NAMES.has(name));

if (extra.length) {
  console.error(`R3 依赖白名单：出现名单外的运行时依赖 ${extra.join(", ")}`);
  console.error(
    "新增运行时依赖须先在 DESIGN 补裁定（AGENTS.md §2.7），再把它带 ruling 加进 gate/deps-allowlist.mjs 的名单；" +
      "bundle 时代（2026-10-12）新依赖默认打进产物并挂 devDependencies，dependencies 保持空。",
  );
  process.exit(1);
}
console.log(`R3 依赖白名单：dependencies ${Object.keys(dependencies).length} 项全部在册（bundle 时代常态为空）✓`);
