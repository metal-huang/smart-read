/**
 * 命中行取窗不变量模糊探针·全量档（bench 度量专用，smoke 档在 tests/unit/hitWindowProbe.test.ts）。
 * 默认 4000 例，seed/例数可调。违规时打印分类计数与首例最小复现构造
 * （line/terms 可直接贴回钉死用例），退出码 1。
 *
 * 用法：npx tsx bench/hitWindowProbeRun.ts [--seed 0x2f6e2b1] [--count 4000]
 */
import { runProbe } from "../tools/hitWindowProbe.js";

const arg = (name: string, def: number): number => {
  const i = process.argv.indexOf(name);
  return i >= 0 && Number.isFinite(Number(process.argv[i + 1])) ? Number(process.argv[i + 1]) : def;
};

const seed = arg("--seed", 0x2f6e2b1);
const count = arg("--count", 4000);
const { violations, cases } = runProbe(seed, count);
console.log(`seed=0x${(seed >>> 0).toString(16)} cases=${cases}`);
if (violations.length === 0) {
  console.log("全部不变量通过");
  process.exit(0);
}
const byInv = new Map<string, number>();
for (const item of violations) byInv.set(item.invariant, (byInv.get(item.invariant) ?? 0) + 1);
console.log("违规分类:", Object.fromEntries(byInv));
const first = violations[0];
console.log(`\n首例 case=${first.caseIdx} 不变量 ${first.invariant}: ${first.detail}`);
console.log(`line = ${JSON.stringify(first.line)}`);
console.log(`terms = ${JSON.stringify(first.terms)}`);
console.log(`payload = ${JSON.stringify(first.payload)}`);
process.exit(1);
