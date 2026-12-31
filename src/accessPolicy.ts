/**
 * 访问边界：目录白名单与单文件大小上限。
 *
 * 控制载体是配置文件（`~/.smartread/config.json`）而非环境变量；无配置文件时全放行。
 *
 * 失效方向：**安全项 fail-closed，便利项回退默认**。配置文件存在却无法解析（JSON 语法错、
 * 类型错、读取失败）时，无法判断白名单是否已设，一律拒绝读取并说明原因；
 * 便利字段（telemetry 等）解读失败只回退默认并记入 warnings，不牵连读取。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { canonicalize, matchKey } from "./pathIdentity.js";
import { CONFIG } from "./config.js";
import { displayPath } from "./util/path/displayPath.js";
import type { TagTokenizerChoice } from "./util/text/wordTokenizer.js";

/** 配置文件默认位置（测试一律显式传 configPath，避免读到本机家目录配置） */
function defaultConfigPath(): string {
  return join(homedir(), ".smartread", "config.json");
}

/**
 * 展开配置值里的波浪号：`~`、`~/`、`~\`（Windows 风格）换成本机主目录后再走规范化；
 * `~user`、`$HOME`、`%USERPROFILE%` 等其余写法原样保留，不报错。
 * home 可注入以便测试；省略时仅在命中波浪号分支才调用 homedir()。
 */
export function expandHome(input: string, home?: string): string {
  if (input === "~") return home ?? homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home ?? homedir(), input.slice(2));
  return input;
}

/** 目标路径的规范化与大小写归一由 ./pathIdentity.js 统一提供 */
function isWithin(dir: string, target: string): boolean {
  const rel = relative(matchKey(dir), matchKey(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 配置文件里 encodingDetector 的合法取值（off 默认） */
export type EncodingDetectorChoice = "off" | "chardet" | "auto";

export class AccessPolicy {
  /** null = 未设白名单（全放行） */
  private allowedDirs: string[] | null = null;
  maxFileSizeBytes: number = CONFIG.maxFileSizeBytes;
  /** 有值即 fail-closed：所有路径都拒，并带回原因 */
  private configError: string | undefined;
  readonly configPath: string;
  /** 便利字段解读结果（回退默认，不牵连读取） */
  readonly convenience: {
    telemetryEnabled: boolean;
    outlineFirstLineEnabled: boolean;
    outlineFirstLineChars: number;
    tagTokenizer: TagTokenizerChoice;
    /** 非 UTF-8 编码探测器开关：off 从不加载；chardet 显式启用；auto 装了就用 */
    encodingDetector: EncodingDetectorChoice;
    /** 实验性结构质量评分（默认关闭） */
    structureQualityEnabled: boolean;
  };
  /** 便利字段形态提醒：回退默认时记录，由服务或 CLI 入口在启动时输出到 stderr */
  readonly warnings: string[] = [];

  constructor(configPath: string = defaultConfigPath()) {
    this.configPath = configPath;
    this.convenience = {
      telemetryEnabled: false,
      outlineFirstLineEnabled: CONFIG.outlineFirstLineEnabled,
      outlineFirstLineChars: CONFIG.outlineFirstLineChars,
      tagTokenizer: "icu",
      encodingDetector: "off",
      structureQualityEnabled: false,
    };
    this.load();
  }

  /** 返回拒绝原因；undefined = 放行 */
  checkPath(absPath: string): string | undefined {
    if (this.configError) {
      return `Configuration cannot be interpreted; access is denied fail-closed so security boundaries do not fail silently: ${displayPath(this.configPath)} — ${this.configError}. Fix or delete this file to restore access.`;
    }
    if (!this.allowedDirs) return undefined;
    const target = canonicalize(absPath);
    if (this.allowedDirs.some((dir) => isWithin(dir, target))) return undefined;
    return `Path is outside the allowlist: ${displayPath(absPath)} (after symlink resolution: ${displayPath(target)}). Configure allowedDirs in ${displayPath(this.configPath)}; add this path if access is intended, or use the native Read/Grep tools`;
  }

  private load(): void {
    if (!existsSync(this.configPath)) return; // 无配置文件 ⇒ 全放行（默认零摩擦）
    let raw: string;
    try {
      raw = readFileSync(this.configPath, "utf8");
    } catch (err) {
      this.configError = `Read failed (${(err as Error).name})`;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.configError = `JSON syntax error (${(err as Error).message})`;
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.configError = "Top-level value is not an object";
      return;
    }
    const applied = this.applySecurityFields(parsed as Record<string, unknown>);
    if (applied) this.configError = applied;
    else this.applyConvenienceFields(parsed as Record<string, unknown>);
  }

  /**
   * 只校验安全字段：未知字段一律忽略（便利字段由 applyConvenienceFields 解读并负责回退默认）。
   * 返回错误原因即视为安全字段不可信 ⇒ 上层 fail-closed。
   */
  private applySecurityFields(obj: Record<string, unknown>): string | undefined {
    if ("allowedDirs" in obj) {
      const dirs = obj.allowedDirs;
      if (!Array.isArray(dirs) || dirs.some((d) => typeof d !== "string" || d.trim().length === 0)) {
        return "allowedDirs must be an array of strings";
      }
      // 空数组是"有意收紧到零目录"而不是"没配置"，保持字面语义；`~` 先展开成本机主目录再规范化
      this.allowedDirs = (dirs as string[]).map((d) => canonicalize(expandHome(d)));
    }
    if ("maxFileSizeBytes" in obj) {
      const limit = obj.maxFileSizeBytes;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
        return "maxFileSizeBytes must be a positive integer";
      }
      this.maxFileSizeBytes = limit;
    }
    return undefined;
  }

  /**
   * 便利字段：解读失败只回退默认，不牵连读取（与安全项的 fail-closed 相对）。
   * 安全字段出错时跳过本步——配置不可信时不开任何便利开关。
   * 形态错的字段逐一记入 warnings，由服务或 CLI 入口在启动时输出到 stderr。
   */
  private applyConvenienceFields(obj: Record<string, unknown>): void {
    if ("telemetry" in obj) {
      const t = obj.telemetry;
      if (typeof t === "object" && t !== null && !Array.isArray(t)) {
        const rec = t as Record<string, unknown>;
        if ("enabled" in rec) {
          if (typeof rec.enabled === "boolean") this.convenience.telemetryEnabled = rec.enabled;
          else
            this.warnings.push(
              `telemetry.enabled must be true or false (received ${JSON.stringify(rec.enabled)}); falling back to default (off)`,
            );
        }
      } else {
        this.warnings.push(
          `telemetry must be an object like { "enabled": true } (received ${JSON.stringify(t)}); falling back to default (off)`,
        );
      }
    }
    if ("outlineFirstLineEnabled" in obj) {
      const v = obj.outlineFirstLineEnabled;
      if (typeof v === "boolean") this.convenience.outlineFirstLineEnabled = v;
      else
        this.warnings.push(
          `outlineFirstLineEnabled must be true or false (received ${JSON.stringify(v)}); falling back to default`,
        );
    }
    if ("outlineFirstLineChars" in obj) {
      const v = obj.outlineFirstLineChars;
      if (typeof v === "number" && Number.isInteger(v) && v >= 1) this.convenience.outlineFirstLineChars = v;
      else
        this.warnings.push(
          `outlineFirstLineChars must be a positive integer (received ${JSON.stringify(v)}); falling back to default`,
        );
    }
    if ("tagTokenizer" in obj) {
      const v = obj.tagTokenizer;
      if (v === "icu" || v === "jieba" || v === "auto") this.convenience.tagTokenizer = v;
      else
        this.warnings.push(
          `tagTokenizer must be "icu", "jieba", or "auto" (received ${JSON.stringify(v)}); falling back to default (icu)`,
        );
    }
    if ("encodingDetector" in obj) {
      const v = obj.encodingDetector;
      if (v === "off" || v === "chardet" || v === "auto") this.convenience.encodingDetector = v;
      else
        this.warnings.push(
          `encodingDetector must be "off", "chardet", or "auto" (received ${JSON.stringify(v)}); falling back to default (off)`,
        );
    }
    if ("structureQuality" in obj) {
      const rec = obj.structureQuality;
      if (typeof rec === "object" && rec !== null && !Array.isArray(rec)) {
        if ("enabled" in rec) {
          if (typeof (rec as Record<string, unknown>).enabled === "boolean")
            this.convenience.structureQualityEnabled = (rec as Record<string, unknown>).enabled as boolean;
          else
            this.warnings.push(
              `structureQuality.enabled must be true or false (received ${JSON.stringify((rec as Record<string, unknown>).enabled)}); falling back to default (off)`,
            );
        }
      } else {
        this.warnings.push(
          `structureQuality must be an object like { "enabled": true } (received ${JSON.stringify(rec)}); falling back to default (off)`,
        );
      }
    }
  }
}
