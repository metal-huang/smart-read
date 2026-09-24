/**
 * commit-msg 钩子：提交信息格式校验（门禁设计 §3，G26 之外的机器把关）。
 * 本仓历史已是「type(scope): 中文描述」，故格式无需变更、历史无需重写。
 * 用法：node gate/commit-msg.mjs <消息文件>（由 .husky/commit-msg 调用）
 */
import { readFileSync } from "node:fs";

const TYPES = ["feat", "fix", "refactor", "docs", "test", "chore", "perf", "ci", "build", "style"];
const HAS_CJK = /[一-鿿]/;

const raw = readFileSync(process.argv[2], "utf8");
const subject = raw.split("\n").find((line) => line.trim() && !line.startsWith("#"))?.trim() ?? "";

// 豁免：合并、回滚、fixup/squash 由工具生成，改它们没意义
if (/^(Merge |Revert |fixup!|squash!)/.test(subject)) process.exit(0);

const failures = [];
if (!subject) failures.push("主题行为空");
else {
  const match = subject.match(/^([a-z]+)(\([^)]*\))?!?: (.+)$/);
  if (!match) failures.push("须为 type(scope): 描述 形式（scope 可省），冒号后一个空格");
  else {
    if (!TYPES.includes(match[1])) failures.push(`type 只能是 ${TYPES.join("/") || "（空）"}，收到 "${match[1]}"`);
    if (!HAS_CJK.test(match[3])) failures.push("描述须含中文（本仓提交说明统一中文）");
  }
  if (subject.length > 72) failures.push(`主题 ${subject.length} 字符，上限 72`);
  if (/[。.]$/.test(subject)) failures.push("主题结尾不要带句号");
}

if (failures.length) {
  console.error("提交信息不合规：");
  for (const f of failures) console.error(`  - ${f}`);
  console.error(`\n收到：${subject}`);
  console.error("示例：docs(门禁): 补一条批 3 前置");
  process.exit(1);
}
