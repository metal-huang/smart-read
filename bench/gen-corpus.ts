#!/usr/bin/env tsx
/**
 * 合成语料生成器（DESIGN M2.5 §8 H2/H5）。
 *
 * 产物写 bench/corpus/（gitignore，数据集不入库）；同时写 manifest.json 记规模与校验和。
 * 性能基线（DESIGN M2.5 §1）在 scale=1 下重现——改词表或种子公式会使基线失效。
 *
 * 用词表轮换拼句而非重复同一段：纯重复文本会被 BPE 高度压缩，导致 token 数虚低、
 * 截断与预算测试失去意义（IMPL M2 §6 踩过的坑）。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStructure } from "../src/pipeline/structureParser.js";
import { scoreStructure } from "../src/pipeline/structureScorer.js";
import { estimateTokens } from "../src/tokenEstimator.js";

const OUT_DIR = fileURLToPath(new URL("./corpus/", import.meta.url));

/** 中文词表：CJK 约 1 字 1 token，是最坏密度侧（编码吞吐仅为西文的约 1/10） */
const WORDS = [
  "平台吞吐", "延迟指标", "分区副本", "一致性", "网关路由", "缓冲节流", "回填校验", "压缩分段", "分片", "热键",
];

function sentence(words: string[], perSentence: number, seed: number): string {
  return (
    Array.from({ length: perSentence }, (_, j) => words[(seed * 7 + j * 5) % words.length]!).join("，") +
    `，批次 ${seed}。`
  );
}

function paragraph(seed: number, count: number, words: string[], perSentence: number): string {
  return Array.from({ length: count }, (_, i) => sentence(words, perSentence, seed + i)).join(" ");
}

interface Shape {
  file: string;
  label: string;
  /** 结构用途，写进 manifest 供人读 */
  purpose: string;
  build: (scale: number) => string;
}

const SHAPES: Shape[] = [
  {
    // 基线：45.08 万字符 / 1040 个标题（40 + 200 + 800），三层
    file: "structured-chapters.md",
    label: "三层结构化长文（1040 标题 @scale1）",
    purpose: "overview 冷/热耗时、大纲响应体占比",
    build: (scale) => {
      const w = WORDS.slice(0, 8);
      let seed = 0;
      const parts: string[] = [];
      for (let ch = 1; ch <= 40 * scale; ch++) {
        parts.push(`# 第${ch}章 总览\n\n${paragraph((seed += 3), 4, w, 10)}\n`);
        for (let s = 1; s <= 5; s++) {
          parts.push(`## ${ch}.${s} 服务划分\n\n${paragraph((seed += 3), 5, w, 10)}\n`);
          for (let k = 1; k <= 4; k++) {
            parts.push(`### ${ch}.${s}.${k} 网关层\n\n${paragraph((seed += 3), 8, w, 10)}\n`);
          }
        }
      }
      return parts.join("\n");
    },
  },
  {
    // 基线：61.67 万字符集中在单个二级节内，无子节
    file: "giant-section.md",
    label: "单巨型节（61.6 万字符 @scale1）",
    purpose: "截断二分与剩余量计数的成本、续读单跳耗时",
    build: (scale) => {
      const w = WORDS.slice(0, 6);
      let seed = 0;
      const parts: string[] = ["# 大节\n", "## 小引子\n\n短内容。\n", "## 巨型节\n"];
      for (let i = 0; i < 900 * scale; i++) parts.push(paragraph((seed += 3), 12, w, 10) + "\n\n");
      return parts.join("\n");
    },
  },
  {
    // 基线：5.55 万字符 / 600 个自然段，无标题 → degraded_summary
    file: "flat-prose.md",
    label: "无标题散文（600 段 @scale1）",
    purpose: "降级分段粒度、降级路径大纲占比（基线 150%）。注意：相邻段落共用错位句子，衔接度指标偏高，勿用于评分器衔接度校准",
    build: (scale) => {
      const w = WORDS.slice(0, 5);
      return Array.from({ length: 600 * scale }, (_, i) => sentence(w, 8, i) + sentence(w, 8, i + 1)).join("\n\n");
    },
  },
  {
    // 基线：根下 300 个同级节，正文各十余字
    file: "wide-siblings.md",
    label: "扁平超宽（300 同级节 @scale1）",
    purpose: "同级节数无上限时的响应体开销（E 组前基线 2158 token 读 13 字符；E 组后须与兄弟数无关）",
    build: (scale) => {
      const parts: string[] = ["# 根\n"];
      for (let i = 0; i < 300 * scale; i++) parts.push(`## 节${i}\n\n内容 ${i}。\n`);
      return parts.join("\n");
    },
  },
  {
    // 评分器专用：真实「东拉西扯」——每段换一个互不相干的主题词表
    file: "rambling-prose.md",
    label: "东拉西扯散文（20 主题轮换 60 段 @scale1）",
    purpose:
      "评分器低分档用例（DESIGN M2.5 §10 裁定 3 的行为分支验证）。flat-prose 相邻段共用整句、衔接度饱和，不能用于此",
    build: (scale) => {
      // 20 组主题、每组 10 词，组间词汇零重叠 ⇒ 相邻段 bigram 交集为空 ⇒ 衔接度趋 0。
      // 取词步长 3 与词表长度 10 互质，保证句内十取八不重复（重复文本会被 BPE 高度压缩、token 虚低）。
      const TOPICS = [
        ["罗盘", "潮汐", "舷侧", "灯塔", "缆绳", "罗经", "吃水", "航速", "港湾", "舵轮"],
        ["犁沟", "灌溉", "墒情", "茬口", "粮仓", "肥料", "垄作", "除草", "收割", "土壤"],
        ["脉搏", "缝合", "病灶", "处方", "麻醉", "导管", "清创", "查体", "体温", "药剂"],
        ["承重", "脚手架", "拱顶", "幕墙", "地基", "梁柱", "砌筑", "抹灰", "模板", "钢筋"],
        ["节拍", "和声", "定音", "弦乐", "休止", "音阶", "指挥", "乐谱", "共鸣", "调式"],
        ["经纬", "梭子", "染缸", "提花", "纺锤", "经轴", "浆纱", "布边", "络丝", "织口"],
        ["熔炉", "锻打", "淬火", "矿渣", "合金", "浇铸", "轧辊", "退火", "精炼", "钢水"],
        ["星等", "彗尾", "黄道", "视差", "天顶", "赤纬", "掩星", "光谱", "陨星", "星团"],
        ["火候", "煨炖", "勾芡", "香料", "刀工", "焯水", "卤汁", "翻炒", "醒面", "高汤"],
        ["条款", "诉讼", "传票", "仲裁", "判例", "庭审", "辩护", "卷宗", "时效", "送达"],
        ["修剪", "嫁接", "堆肥", "花芽", "苗床", "搭架", "疏果", "施肥", "扦插", "盆栽"],
        ["排版", "油墨", "制版", "校样", "出血", "咬口", "网点", "拼版", "打样", "纸道"],
        ["拖网", "渔汛", "养殖", "咸潮", "舱冰", "围网", "放流", "起捕", "分拣", "腌渍"],
        ["竖井", "巷道", "矿脉", "通风", "支护", "采场", "崩落", "提升", "充填", "开拓"],
        ["圈舍", "转场", "防疫", "剪毛", "草场", "补饲", "配种", "断奶", "驱赶", "牧场"],
        ["游丝", "齿轮", "擒纵", "发条", "校准", "夹板", "摆轮", "表盘", "上弦", "宝石"],
        ["坯体", "釉料", "拉坯", "窑温", "素烧", "利坯", "施釉", "成型", "陈腐", "匣钵"],
        ["发酵", "酒曲", "窖池", "蒸馏", "陈化", "糖化", "渣料", "出酒", "勾调", "贮存"],
        ["鞣制", "刮软", "裁片", "缝线", "上光", "浸灰", "脱脂", "染色", "绷板", "磨革"],
        ["纸浆", "抄纸", "帘网", "压榨", "烘干", "打浆", "施胶", "卷取", "切纸", "白水"],
      ];
      return Array.from({ length: 60 * scale }, (_, i) => {
        const topic = TOPICS[i % TOPICS.length]!;
        return Array.from({ length: 14 }, (_, p) =>
          Array.from({ length: 8 }, (_, j) => topic[(i * 7 + p * 5 + j * 3) % topic.length]!).join("、"),
        ).join("，");
      }).join("\n\n");
    },
  },
];

interface ManifestEntry {
  file: string;
  label: string;
  purpose: string;
  chars: number;
  bytes: number;
  sha256_12: string;
  /** 评分器实测值：让"这份语料能不能验低分档"在生成时就能看见，不必等人误用后才发现 */
  structure_score: { score: number; cohesion: number; dispersion: number };
}

function main(): void {
  const arg = process.argv.find((a) => a.startsWith("--scale="));
  const scale = arg ? Number(arg.split("=")[1]) : 1;
  if (!Number.isInteger(scale) || scale < 1) {
    console.error(`--scale 必须是 ≥1 的整数，收到：${arg ?? "(未提供)"}`);
    process.exit(1);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const entries: ManifestEntry[] = [];
  for (const shape of SHAPES) {
    const text = shape.build(scale);
    writeFileSync(`${OUT_DIR}${shape.file}`, text, "utf8");
    const scored = scoreStructure(parseStructure(text), estimateTokens(text));
    entries.push({
      file: shape.file,
      label: shape.label,
      purpose: shape.purpose,
      chars: text.length,
      bytes: Buffer.byteLength(text),
      sha256_12: createHash("sha256").update(text).digest("hex").slice(0, 12),
      structure_score: {
        score: scored.score,
        cohesion: scored.metrics.lexical_cohesion,
        dispersion: scored.metrics.top_term_dispersion,
      },
    });
    console.log(
      `${shape.file.padEnd(24)} ${String(text.length).padStart(8)} 字符  评分 ${String(scored.score).padStart(5)}  衔接度 ${String(scored.metrics.lexical_cohesion).padStart(6)}  离散度 ${String(scored.metrics.top_term_dispersion).padStart(6)}`,
    );
  }
  writeFileSync(
    `${OUT_DIR}manifest.json`,
    JSON.stringify({ generator: "bench/gen-corpus.ts", scale, entries }, null, 2),
    "utf8",
  );
  console.log(`\n→ ${OUT_DIR}（含 manifest.json）`);
  console.log("下一步：npm run bench:perf 取性能基线");
}

main();
