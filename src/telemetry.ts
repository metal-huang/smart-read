/**
 * 本地遥测落盘：按日追加 JSONL（`~/.smartread/metrics/YYYYMMDD.jsonl`），默认关闭、显式开启、写失败静默。
 * 仅作旁路观察，永不记录文档内容，关闭时读取行为不变。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MetricsSink, RequestMetric } from "./metrics.js";

function defaultDir(): string {
  return join(homedir(), ".smartread", "metrics");
}

function todayFile(dir: string): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return join(dir, `${y}${m}${day}.jsonl`);
}

/** 落盘 sink：追加一行 JSONL，任何写失败都静默吞掉（磁盘满、权限、编码） */
export function createFileSink(dir?: string): MetricsSink {
  const base = dir ?? defaultDir();
  return {
    record(metric: RequestMetric): void {
      const line = JSON.stringify({ ts: Date.now(), ...metric }) + "\n";
      const file = todayFile(base);
      mkdirSync(base, { recursive: true });
      appendFileSync(file, line, "utf8");
    },
  };
}
