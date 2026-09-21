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
    purpose: "breadcrumb.siblings 无上限的响应体开销（基线 2158 token 读 13 字符）",
    build: (scale) => {
      const parts: string[] = ["# 根\n"];
      for (let i = 0; i < 300 * scale; i++) parts.push(`## 节${i}\n\n内容 ${i}。\n`);
      return parts.join("\n");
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
    entries.push({
      file: shape.file,
      label: shape.label,
      purpose: shape.purpose,
      chars: text.length,
      bytes: Buffer.byteLength(text),
      sha256_12: createHash("sha256").update(text).digest("hex").slice(0, 12),
    });
    console.log(`${shape.file.padEnd(24)} scale=${scale}  ${String(text.length).padStart(8)} 字符 / ${String(Buffer.byteLength(text)).padStart(9)} 字节`);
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
