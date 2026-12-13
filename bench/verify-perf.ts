#!/usr/bin/env tsx
/**
 * 性能守卫（DESIGN M2.5 §8 H3）。与度量台分工：`bench:perf` 只看不判，本脚本只判不看。
 *
 * 三条纪律（§8 H3 + 门禁方案 G20/G25 同源）：
 * 1. **确定性指标锁死**：字节数、条目数、窗数、占比这类逐次全等的值按精确值/紧区间断言；
 * 2. **耗时分两类检查项**：冷启动那类检查项取 3 次中位数再乘 1.3（同一指标跨日波动可达 2.5 倍，54–135ms，
 *    单次测量的 1.3 倍会把机器噪声判成回归）；稳态测试项判定线取 max(基线×1.5, 基线+噪声偏移)
 *    （比例地板 (c′)，依据见 HOT_NOISE_OFFSET_MS 注释）且信任 tinybench 的样本收敛，
 *    但**额外判离散度**——rme 超 20% 就当本轮数不可信并报错，不拿噪声数去比对基线；
 * 3. **每语料独立子进程**：共用进程被前序用例的 JIT 预热污染，数字不可信（度量台头注同此）。
 *
 * 语料缺失 ⇒ 明确报错退出，绝不静默跳过（跳过会让守卫长期假绿）。
 * 档位：全档（默认，含耗时与稳态两类检查项）挂 `check:full`；`--deterministic` 只跑确定性断言，
 * 给 pre-commit 用（G20 第三次拍板：钩子里只放不会因机器忙而误红的那类判定）。
 *
 * 用法：npm run check:perf            全档（3 轮 + 耗时 + 稳态）
 *      npm run check:guard           确定性检查项（2 轮，钩子实跑的就是这条）
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../src/config.js";

const CORPUS = fileURLToPath(new URL("./corpus/", import.meta.url));
const MEASURE = fileURLToPath(new URL("./measure-perf.ts", import.meta.url));
const MEASURE_HOT = fileURLToPath(new URL("./measure-hot.ts", import.meta.url));
const KEYS = ["structured", "giant", "prose", "wide"] as const;
type Key = (typeof KEYS)[number];
type MetricId = string;

/**
 * 耗时类指标的基线（ms）；缓冲见 TIME_BUFFER。**这批不止一个日期**：2026-09-24（裁定 23 摘掉编码器后）重钉了一批，
 * `structured.outline_cold_ms` 又于 2026-09-26 批 B 单独重钉——逐条以行内注释为准，别拿一个日期当整表日期用。
 * 这批数字比 09-22 那批低一个量级——不是优化了实现，是**裁定 23 摘掉了 BPE 编码器**：
 * 装载全文与截断二分都跑真分词，中文长段上还是平方成本（旧基线 outline_cold 3000ms 即其结果）。
 * 重钉是必须的：留着 3000 的话，将来退回 2000ms 也算"通过"，守卫就成了装饰。
 */
const TIME_BASELINE: Record<MetricId, number> = {
  // 2026-10-09 tags 词切重钉（240→590，实测中位 581/587）：建索引多一遍按词切分（DESIGN 20261009
  // tags切词 T1/T7 的设计内成本；对照实验：跳过词切回到 247/249ms）。超 T7 预期 2 倍（实际 2.4 倍），
  // 已回 DESIGN T7 回写实测与处置
  "structured.outline_cold_ms": 590,
  // 2026-10-09 tags 词切重钉（1→50，实测中位 48/50/51）：重解析后的 V8 大 GC 停顿落点漂进本测量
  //（--expose-gc 实证：冷后强制 gc 则热调用恒 1ms）。稳态热路径由 tinybench hot 项另守（0.29ms 对 0.66 上限）
  "structured.outline_hot_ms": 50,
  // 2026-11-17 用户拍板重钉（2→4）：响应预算双闸后巨型节首跳每段读约 3 倍内容（18000B vs 6000B），
  // 首跳从 ~2ms 升到 ~3ms（base 3067644 恒 2ms、本分支 2–3ms 跨刻度），属设计内成本；留缓冲上限=4×1.3=5.2ms
  // 2026-11-18 再钉（4→6）：平铺超长节截断新增 paragraph_map，巨型节首跳需按本节根级段落区间采样并逐条摘 clue
  // （DESIGN 方案乙）。这是设计内成本、非退化：整节 mdast 重解析已被避免（改走文档解析期段落区间 + 只解析被采样
  // 段落），实测首跳 4–6ms；续读跳命中按节记忆、保持 ~1ms（hop2 基线不动）。缓冲上限=6×1.3=7.8ms。
  "giant.hop1_ms": 6,
  "giant.hop2_ms": 1,
  // 2026-10-09 tags 词切重钉（60→105，实测中位 104/106）：同上，词切遍历降级 chunk 桶全文
  "prose.degraded_outline_cold_ms": 105,
};
const TIME_BUFFER = 1.3;
/**
 * 绝对下限（只对非毫秒级检查项生效）：重量级指标的测量法是"每轮独立子进程取 Date.now 差"，
 * 邻居进程抖动能把个位数毫秒顶成十几毫秒，10ms 下限吸收这层噪声（误报一次的守卫，之后没人再信）。
 * 毫秒级检查项（base < 10ms）**不吃**这个下限：2026-09-24 实测三项中位 1~2ms，一律被顶成
 * 10ms 上限，退化 2 倍都不红，哨兵形同关闭（2026-10-06 台账「守卫与度量五条恒绿」条 2 治本）。
 */
const TIME_FLOOR_MS = 10;
/**
 * 毫秒级检查项的比例地板偏移：上限 = max(base × TIME_BUFFER, base + TIME_MS_TIER_OFFSET_MS)。
 * base=1ms 时上限 1.5ms——退化 2 倍必红；0.5ms 吸收这套测量法（独立子进程 + Date.now）的粒度抖动。
 * 代价写明白：毫秒级检查项守得住倍数级退化，亚毫秒级的绝对漂移归稳态测试项（tinybench 数千样本）管。
 * ⚠ 边界（2026-10-07 对抗审查 P2-1）：本档为毫秒级基线设计；将来若引入**亚毫秒**基线，
 * +0.5 偏移会静默放水（base=0.05 ⇒ 上限 0.55，11 倍余量）——届时须再分档，别复用本档。
 */
const TIME_MS_TIER_OFFSET_MS = 0.5;

/** 耗时类检查项上限：毫秒级检查项走比例地板，其余走 10ms 绝对下限（分档依据见两个常量注释） */
function timeLimit(base: number): { limit: number; floorNote: string } {
  const buffered = base * TIME_BUFFER;
  if (base < TIME_FLOOR_MS) {
    const limit = Math.max(buffered, base + TIME_MS_TIER_OFFSET_MS);
    return {
      limit,
      floorNote: limit > buffered ? `，比例地板 +${TIME_MS_TIER_OFFSET_MS}ms 接管` : "",
    };
  }
  const limit = Math.max(buffered, TIME_FLOOR_MS);
  return { limit, floorNote: limit > buffered ? `，取下限 ${TIME_FLOOR_MS}ms` : "" };
}
/**
 * 档位开关（2026-09-24 G20 第三次拍板的落点）：
 *   --deterministic 只跑确定性断言——给 pre-commit 用。这类判定逐次全等，不会因为机器忙而误红；
 *   --runs=N        自定义轮数，默认全档 3 轮、确定性档 2 轮（2 轮是"轮间极差"探针的最低轮数）。
 * 耗时与稳态两类检查项**不进钩子**：它们现在落在 1~2ms，与别的检查抢 CPU 就会被自己的噪声判红。
 *
 * RUNS 下限硬校验（2026-10-07，台账 runs=1 条，方案 a 拒绝）：显式传 --runs=1/0/负数/非数字时
 * 每个指标只剩 ≤1 个样本，轮间极差恒 0，"逐字全等"哨兵永不触发却照样打印全绿——与缺语料
 * 同罪，硬报错而非静默放行。默认值（2/3）天然合法，不受此拦。
 */
const DETERMINISTIC_ONLY = process.argv.includes("--deterministic");
const RUNS_ARG = process.argv.find((a) => a.startsWith("--runs="))?.split("=")[1];
const RUNS = Number(RUNS_ARG ?? (DETERMINISTIC_ONLY ? 2 : 3));
if (!Number.isInteger(RUNS) || RUNS < 2) {
  console.error(
    `--runs=${RUNS_ARG === "" ? "(空串)" : RUNS_ARG} 无效：轮间极差探针至少需要 2 轮——单轮时每个指标只有 1 个样本，极差恒 0，` +
      `确定性哨兵形同关闭。请传 ≥2 的整数，或不传走默认值（确定性档 2 / 全档 3）。`,
  );
  process.exit(1);
}

/**
 * 稳态测试项（裁定 18 的第二类检查项，`bench/measure-hot.ts` 用 tinybench 原生 API 出数）。
 * 基线的日期逐条见行内注释（不止一批：09-24 首钉、10-06 治本后重钉、11-01 标题匹配那条测试项重钉）；
 * 判定线 = max(基线×1.5, 基线+HOT_NOISE_OFFSET_MS)：×1.5 比冷启动那类检查项的 1.3 宽，
 * 因为这条测的是 0.1ms 量级、更容易被邻居进程与 GC 撞到；偏移项是比例地板，
 * 只在基线低于 0.1ms 的那些项上接管，取代 2026-10-05 被判"过火"的绝对地板 0.5ms。
 * `HOT_RME_CEILING_PCT` 不是性能判定而是**测量有效性**判定：样本离散度超 20% 说明这台机器
 * 当时的数不可信，判红并说明原因，好过拿一个噪声数去比对基线。2026-11-01 用户拍板：本机有
 * 其他负载，共享机器的质量阈由 5% 放宽到 20%。
 */
const HOT_BASELINE: Record<string, number> = {
  // 2026-10-06 第二档重钉（复审 P0-1 治本后水位）：对抗审查逐提交 bisect 证明 10-06 第一档把
  // f1154d9（10-02，每请求新增 identityKey→realpathSync ≈0.03ms，六项一致 +0.05~0.1ms）这笔
  // **实现层开销**误当设计漂移吸收了；治本（identityFromStat 改取 stat 的 dev+ino，零增量系统调用，
  // 见 pathIdentity.ts）后回落：section_full 0.10~0.11→0.060~0.075、chunk 0.20~0.25→0.099~0.148、
  // degraded 0.14~0.16→0.111~0.127、标题匹配那条测试项 0.167~0.194→0.125~0.170（09-26 那枚 0.194 钉本身就是
  // 负载机上的虚高——同代码今日复测 0.125~0.13，故一并下修重钉）。outline 两条残留 1.16~1.26x
  // 是 tags 上大纲行（5cf7400，09-26）的真实设计成本，不回落是对的。
  // 当日实测（本机 8 连跑，CPU ~6% 安静段，剔除 rme>5% 的无效跑，mean 向上取整）：
  //   struct 0.392~0.433 / paged 0.381~0.415 / degraded 0.111~0.127 / full 0.060~0.075 /
  //   heading 0.125~0.170 / chunk 0.099~0.148
  // 上一档 2026-09-24 裁定 22 落地后重标（当日实测 mean 向上取整）：两条 outline 检查项各涨约五成——
  // 字节主闸之下首窗从 137 条涨到 240 条（整份骨架一趟给完），装配量随之变大，不是变慢。
  // 再上一档（裁定 23 摘编码器，同日）：section 两类检查项掉了一个数量级——截断二分原先每挪一步
  // 重跑一次全文 BPE，现在只走折算；取点方式也同步改成"候选里取中位"，不再写死 token 区间。
  outline_structured_hot: 0.44,
  // 2026-10-06 换载体重钉（0.42 → 0.66）：旧的那项因 structured 首窗装完整份骨架、游标恒 null
  // 而空转（与上一项同路径，台账「五条恒绿」条 3），0.42 这个钉作废；现载体是 measure-hot 自建的
  // 2500 节多窗文档（bench/corpus/paged-skeleton.md），量的是真翻页。当日 4 跑 mean 0.61~0.66
  // （rme 0.7~2.2%），向上取整钉 0.66——载体变了必须重钉，这不是"改阈值修绿"
  outline_paged_hot: 0.66,
  outline_degraded_hot: 0.13,
  section_full_hot: 0.08,
  // 裁定 24 的标题匹配那条测试项：`heading` 要把全量节点各归一一次形态再比对，是 O(节数) 的——这一项守住它。
  // 钉值史：09-26 首钉 0.194 为负载机虚高，10-06 下修为 0.17；2026-11-01 共享机器重钉为 0.43，
  // 旧六轮 mean 0.2379~0.2669 加当日补四轮 0.3463~0.4247（补四轮 rme 均 ≤20%），最大 mean 向上取整到 0.01ms；
  // 0.4247 相对偏高但原样纳入，完整样本见当日 IMPL。chunk 基线不动。
  section_heading_hot: 0.43,
  section_chunk_hot: 0.15,
};
const HOT_BUFFER = 1.5;
/**
 * 噪声偏移（2026-10-06 校准，替代被开发者判"过火"的绝对地板 HOT_FLOOR_MS=0.5——它把四条检查项
 * 的判定线一律顶成 0.5ms，5~7 倍退化都不报，哨兵被关掉）。判定线形态 (c′)：max(base×HOT_BUFFER,
 * base+HOT_NOISE_OFFSET_MS)——比例项守大步退化，偏移项在 base<0.1ms 的那些项上接管
 * （P0-1 治本后 section_full_hot 基线 0.08，偏移项真实接管：上限 0.13 而非 0.12，不是死代码）。
 * 取值依据：当日两批连跑中，安静段（CPU 4~8%）各项轮间 mean 极差 0.011~0.049ms（rme 有效、
 * 即未触 5% 质检闸的样本）；取 0.05 覆盖该漂移上限。
 * 边界如实写（复审 P1-4）：本偏移只覆盖**安静环境**的轮间漂移。机器持续负载会抬高整轮 mean
 * 而 rme 未必超当前质检闸——这种形态两边都不管：rme 质检闸抓不到它，偏移也不吸收它（吸收等于把
 * "机器忙"算进性能预算，哨兵再次变哑），只能靠 ×1.5 缓冲兜底，超限判红后由人看机器状态分辨。
 */
const HOT_NOISE_OFFSET_MS = 0.05;
// 2026-11-01 用户拍板：共享机器有其他负载，rme 测量有效性阈由 5% 放宽到 20%。
const HOT_RME_CEILING_PCT = 20;

interface Check {
  id: string;
  max?: number;
  min?: number;
  exact?: number;
  why: string;
}

/** 确定性守卫：宁可今天红，也不让回归悄悄溜过去 */
const CHECKS: Check[] = [
  // 结构化长文（1040 节 / 124 万字节）
  {
    id: "structured.doc_bytes",
    exact: 1_239_972,
    why: "全文字节数变了说明语料变了，其余比例类阈值同时失效。1239972 是 2026-10-08 E1 字节口径首钉（Buffer.byteLength 精确可数；旧口径 doc_tokens 610619 是折算估算，已随 E1 退役）",
  },
  { id: "structured.total_sections", exact: 1_040, why: "大纲节数由语料决定" },
  {
    id: "structured.first_window_body_bytes",
    max: 16_000,
    why: "首窗必须是地图不是领土。2026-09-26 M4 裁定 4 大纲行追加 tags 后水位 5887 折算 token；2026-10-08 E1 字节口径重标：大纲行尾注换字节数后实测水位 14519 B，钉 16000（+10% 余量；确定性指标无抖动）",
  },
  {
    id: "structured.first_window_response_bytes",
    max: 18_000,
    why: `裁定 22 的主闸口径就是它：整次响应的 UTF-8 字节（含响应包装、评分、指南、frontmatter 信息区原文），硬顶 ${CONFIG.outlineWindowMaxBytes}。2026-10-08 E1 尾注换字节后实测水位 16289（尾注规模值位数变长所致），重钉 18000（+10.5% 余量），离硬顶仍有 2.5 倍余量`,
  },
  {
    id: "structured.first_window_ratio_pct",
    max: 1.5,
    why: "AC-1 要求 <10%；2026-10-08 E1 字节口径实测 1.17%，仍留 8 倍余量",
  },
  {
    id: "structured.full_outline_ratio_pct",
    max: 5,
    why: "完整大纲占全文比：C1 前 32.9% → 骨架折叠后 1.8% → 裁定 20 换载体后 1.0% → E1 字节口径 1.17%（条数守卫已锁死，这条是成本面兜底）",
  },
  {
    id: "structured.full_outline_windows",
    exact: 1,
    why: "翻页窗数是预算机制的行为指纹：86 → 8（骨架折叠）→ 2（裁定 20 换 Markdown 载体）→ **1**（裁定 22 双闸：整份骨架 10.5 KB 远在主闸内，2026-09-24）",
  },
  { id: "structured.full_outline_entries", exact: 240, why: "呈现序列条数＝前两层骨架。折叠失效会立刻涨回 1040" },
  {
    id: "structured.first_window_entries",
    min: 240,
    why: "写进契约的承诺（裁定 22）：折叠线在前、双闸在后，**首窗就是完整份骨架**（240 条 = full_outline_entries）。掉回碎片即判红",
  },
  // 巨型节：单节规模与不再编码剩余全文的账本
  {
    id: "giant.giant_section_bytes",
    exact: 1_725_461,
    why: "该节规模——2026-10-09 起大纲尾注直印精确字节数（k 缩写形废止，盲测实证真 Agent 会猜错缩写单位），本值即大纲印出的字节本身。基线从 1725500 改钉 1725461（2026-10-09）：旧值是 k 缩写形 1725.5k 还原取整的影子，直印后度量台从大纲行解析出真值，测量精度顺带提升 39 字节",
  },
  // 降级散文：分段粒度 + 列表成本
  { id: "prose.paragraph_count", exact: 600, why: "语料段数" },
  { id: "prose.chunk_count", max: 80, why: "C2 前为 600（一段一 chunk）；80 是能容忍的最低压缩比边界" },
  { id: "prose.first_window_ratio_pct", max: 5, why: "降级首窗占比：2026-10-08 E1 字节口径实测 1.28%" },
  { id: "prose.full_list_ratio_pct", max: 20, why: "完整降级列表：C2 前 115%，E1 字节口径实测 1.28%" },
  { id: "prose.full_list_windows", max: 8, why: "列表窗数（C2 前 55；裁定 22 双闸下实测 1 窗，55 条 ≪ 2000 行）" },
  // 扁平超宽：E 组收敛的面包屑
  {
    id: "wide.single_section_body_bytes",
    max: 570,
    why: "E 前 2461 折算 token（299 条兄弟全枚举），E 后 91；2026-09-27 裁定 25 定位凭据从 id 串换成 {line, upto, title} 对象后实测水位 140 折算 token；2026-10-08 E1 字节口径重标：direct_bytes/subtree_bytes 双字段下实测水位 437 B，钉 480（+10% 余量；确定性指标无抖动）；2026-11-10 section 恒定新增 children_total/children_truncated/children_outline_from_line 三字段后实测 517 B，契约变化对应调为 570",
  },
  { id: "wide.breadcrumb_fields", max: 4, why: "面包屑字段数恒定，不随同级数增长" },
  { id: "wide.outline_entries", exact: 301, why: "同级节数" },
  {
    id: "wide.outline_windows",
    exact: 1,
    why: "301 条同级节 ÷ 双闸：9 窗（CSV 载体）→ 2 窗（裁定 20 Markdown 载体）→ 1 窗（裁定 22 字节 + 行双闸，2026-09-24）",
  },
  // search 整次响应字节闸（批 B 裁定 2）——2026-10-06 台账「五条恒绿」条 4 补的唯一探头：
  // 此前守卫表零 search 指标，闸值被改、实现超闸都不会红
  {
    id: "structured.search_response_bytes",
    max: CONFIG.searchResponseMaxBytes,
    why: `search 整次响应硬顶 ${CONFIG.searchResponseMaxBytes} 字节（批 B 裁定 2，与大纲主闸同尺同值、有意并存两常量，等值由 tests/unit/config.test.ts 钉住）。度量台固定 query 实测水位见 measure-perf 行内注释——离闸远是按水位兜底，撞闸行为本身由集成测试的翻转带证明`,
  },
  // 内存面：RSS 受 OS 分配器与 Node 大版本 V8 堆策略影响，只给宽带上限（2026-12-13 用户拍板：Ubuntu Node 24 CI 实测 structured.rss_mb 329MB，320→380）
  {
    id: "structured.rss_mb",
    max: 380,
    why: "反模式 7 的内存面；A 组前实测 220–366MB；2026-12-13 Ubuntu Node 24 CI 实测 329MB，宽带上限调至 380",
  },
  { id: "giant.rss_mb", max: 380, why: "同上（2026-12-13 宽带上限同步 320→380）" },
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function collect(): Record<string, number[]> {
  const acc: Record<string, number[]> = {};
  for (let run = 0; run < RUNS; run++) {
    const out = execFileSync(process.execPath, ["--import", "tsx", MEASURE, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(out) as Record<Key, Record<string, number>>;
    for (const key of KEYS) {
      for (const [metric, value] of Object.entries(parsed[key] ?? {})) {
        const id = `${key}.${metric}`;
        (acc[id] ??= []).push(value);
      }
    }
    process.stdout.write(`  第 ${run + 1}/${RUNS} 轮完成\n`);
  }
  return acc;
}

/** 稳态测试项：一次 spawn 即含数千样本（tinybench 自己收敛），故不重复三轮 */
function checkHot(): { rows: string[]; failures: string[] } {
  const out = execFileSync(process.execPath, ["--import", "tsx", MEASURE_HOT, "--json"], { encoding: "utf8" });
  const results = JSON.parse(out) as Record<string, { mean_ms: number; rme_pct: number }>;
  const rows: string[] = [];
  const failures: string[] = [];
  for (const [id, base] of Object.entries(HOT_BASELINE)) {
    const got = results[id];
    if (!got) {
      failures.push(`${id}：稳态测试项未输出该任务（脚本或任务名被改）`);
      continue;
    }
    const limit = Math.max(base * HOT_BUFFER, base + HOT_NOISE_OFFSET_MS);
    const noisy = got.rme_pct > HOT_RME_CEILING_PCT;
    const over = got.mean_ms > limit;
    const floored = limit > base * HOT_BUFFER;
    rows.push(
      `  ${id.padEnd(24)} mean ${got.mean_ms.toFixed(3)}ms｜上限 ${limit.toFixed(2)}（基线 ×${HOT_BUFFER}${floored ? `，噪声底 +${HOT_NOISE_OFFSET_MS}ms 接管` : ""}）｜rme ±${got.rme_pct}%${over ? "  ✗" : noisy ? "  ⚠" : ""}`,
    );
    if (noisy)
      failures.push(`${id}：样本离散度 ±${got.rme_pct}% 超 ${HOT_RME_CEILING_PCT}% ⇒ 本轮数不可信，先看机器在忙什么`);
    else if (over) failures.push(`${id}：mean ${got.mean_ms}ms 超稳态上限 ${limit.toFixed(2)}ms`);
  }
  return { rows, failures };
}

function main(): void {
  const manifestPath = `${CORPUS}manifest.json`;
  if (!existsSync(manifestPath)) {
    console.error(`语料缺失：${manifestPath}\n先跑：npm run bench:gen（守卫拒绝在无语料时静默通过）`);
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { scale: number };
  if (manifest.scale !== 1) {
    console.error(
      `阈值按 scale=1 标定，当前语料 scale=${manifest.scale}。跑 npm run bench:gen 复原，或改本文件的基线表。`,
    );
    process.exit(1);
  }

  console.log(
    `性能守卫｜${DETERMINISTIC_ONLY ? "确定性档（钩子用）" : "全档"}｜${RUNS} 轮取中位数｜每语料独立子进程｜基线日期逐组见本文件 CHECKS / TIME_BASELINE / HOT_BASELINE 三表各自的行内注释`,
  );
  const samples = collect();
  const failures: string[] = [];
  // 反向自检（与确定性检查项同款，2026-10-06 台账「五条恒绿」条 1 补）：基线表里的每个 id 度量台
  // 必须真吐出来——否则度量台把 outline_cold_ms 改个名，这条带宽就静默不跑了。改名与否是
  // 确定性事实（不随机器忙闲抖动），故两档都查，钩子档也拦。
  for (const id of Object.keys(TIME_BASELINE)) {
    if (!samples[id] || samples[id].length === 0) {
      failures.push(`${id}：度量台未输出该耗时指标（脚本或指标名被改）`);
    }
  }
  const timeReport: string[] = [];
  for (const [id, values] of Object.entries(samples)) {
    const med = median(values);
    const base = TIME_BASELINE[id];
    if (!DETERMINISTIC_ONLY && base !== undefined) {
      const { limit, floorNote } = timeLimit(base);
      timeReport.push(
        `  ${id.padEnd(40)} 中位 ${med.toFixed(1)}｜上限 ${limit.toFixed(1)}（基线 ×${TIME_BUFFER}${floorNote}）${med > limit ? "  ✗" : ""}`,
      );
      if (med > limit) failures.push(`${id}：中位 ${med.toFixed(1)} 超耗时上限 ${limit.toFixed(1)}`);
    }
  }
  for (const check of CHECKS) {
    const values = samples[check.id];
    if (!values || values.length === 0) {
      failures.push(`${check.id}：度量台未输出该指标（脚本或指标名被改）`);
      continue;
    }
    const med = median(values);
    const spread = Math.max(...values) - Math.min(...values);
    if (check.exact !== undefined && med !== check.exact) {
      failures.push(
        `${check.id}：期望恰为 ${check.exact}，实测 ${med}${spread ? `（${RUNS} 轮极差 ${spread}——确定性指标不该有极差）` : ""}｜${check.why}`,
      );
      continue;
    }
    if (spread !== 0 && check.exact !== undefined) {
      failures.push(`${check.id}：确定性指标在 ${RUNS} 轮间抖动（极差 ${spread}）｜${check.why}`);
      continue;
    }
    if (check.max !== undefined && med > check.max)
      failures.push(`${check.id}：${med} > 上限 ${check.max}｜${check.why}`);
    if (check.min !== undefined && med < check.min)
      failures.push(`${check.id}：${med} < 下限 ${check.min}｜${check.why}`);
  }

  /** 确定性档不碰两条耗时类检查项（钩子里不许出现"本轮数不可信"这种解释不清的红） */
  const hot = DETERMINISTIC_ONLY ? { rows: [] as string[], failures: [] as string[] } : checkHot();
  failures.push(...hot.failures);

  if (timeReport.length) console.log(`\n冷启动耗时（软档，${TIME_BUFFER}× 缓冲）：\n${timeReport.join("\n")}`);
  if (hot.rows.length)
    console.log(`\n稳态均值（tinybench 原生，单次即数千样本，${HOT_BUFFER}× 缓冲）：\n${hot.rows.join("\n")}`);
  if (failures.length > 0) {
    console.error(`\n✗ 性能守卫失败 ${failures.length} 项：`);
    for (const f of failures) console.error(`  - ${f}`);
    console.error("\n回归需当场解释：是设计变了（改本文件基线并在 IMPL 记日期）还是实现退化了（修实现）。");
    process.exit(1);
  }
  console.log(
    `\n✓ 性能守卫通过（${CHECKS.length} 项确定性断言${DETERMINISTIC_ONLY ? "｜确定性档" : ` + ${Object.keys(TIME_BASELINE).length} 项冷启动带宽 + ${Object.keys(HOT_BASELINE).length} 项稳态带宽`}）`,
  );
}

main();
