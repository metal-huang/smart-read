/**
 * 访问边界（设计 M2.5 §7.3 G2/G3，裁定 5）：目录白名单与单文件大小上限。
 *
 * 控制载体是**配置文件**（`~/.smartread/config.json`）而非环境变量——开发者明确排除环境变量，
 * 且遥测开关（裁定 13）与它同载体。无配置文件 = 全放行（个人使用零摩擦）。
 *
 * 失效方向（2026-09-22 开发者裁定，2026-10-06 补记为 M2.5 DESIGN §10 裁定 5-补）：**安全项 fail-closed，便利项回退默认**。
 * 配置文件一旦存在却读不出来（JSON 语法错、类型错、编码坏），就无法判断白名单到底有没被设过，
 * 此时一律拒绝读取并说明原因——白名单是用户显式划下的安全边界，静默失效比报错危险；
 * 便利字段（telemetry 等）解读失败只回退默认，不牵连读取。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { canonicalize, matchKey } from "./pathIdentity.js";
import { CONFIG } from "./config.js";
import { displayPath } from "./envelope.js";

/** 配置文件默认位置（测试一律显式传 configPath，避免读到开发者本人的家目录配置） */
function defaultConfigPath(): string {
  return join(homedir(), ".smartread", "config.json");
}

/**
 * 展开配置值里的波浪号（2026-10-06 开发者拍板：只做展开，不做诊断面）：
 * `~` 本身、`~/`、`~\`（Windows 风格）换成本机主目录后再走规范化；
 * `~user`、`$HOME`、`%USERPROFILE%` 等其余写法原样保留——不做半个 shell，也不报错。
 * 先例：官方 MCP filesystem 服务器的 expandHome。home 可注入，测试不依赖执行机家目录；
 * 省略时只在命中波浪号分支才现取 homedir()——不含 `~` 的项不碰它（2026-10-06 复审收紧）。
 */
export function expandHome(input: string, home?: string): string {
  if (input === "~") return home ?? homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home ?? homedir(), input.slice(2));
  return input;
}

/**
 * 目标路径的"真实身份"与大小写归一已挪到 ./pathIdentity.js（2026-10-02：文档身份与白名单共用同一把尺子），
 * 本文件的 checkPath 语义不变。
 */
function isWithin(dir: string, target: string): boolean {
  const rel = relative(matchKey(dir), matchKey(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 配置文件里 tagTokenizer 的合法取值（DESIGN 20261009 裁定 T3） */
export type TagTokenizerChoice = "icu" | "jieba" | "auto";

/** 配置文件里 encodingDetector 的合法取值（DESIGN 20261116 非UTF8编码处理 §四）：off 默认 */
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
    /** 非 UTF-8 编码探测器开关（DESIGN 20261116 §四）：off 默认从不加载；chardet 显式；auto 装了就用 */
    encodingDetector: EncodingDetectorChoice;
    /** 实验性结构质量评分（默认关，2026-10-16 裁定；指标口径重校准完成前不作行为依据） */
    structureQualityEnabled: boolean;
  };
  /** 便利字段形态提醒（2026-10-06 §三-7）：回退默认不再无声，服务入口启动时逐条 stderr 点名 */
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
   * 2026-10-06 §三-7：回退不再全程无声——形态错的字段逐一记入 warnings，
   * 由服务入口在启动时 stderr 点名（唯一现成输出通道；响应包装 notices 不接它，不碰读取契约）。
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
              `telemetry.enabled 必须是 true/false（收到 ${JSON.stringify(rec.enabled)}），已回退默认（关）`,
            );
        }
      } else {
        this.warnings.push('telemetry 必须写成对象形态 { "enabled": true }（收到非对象值会被忽略），已回退默认（关）');
      }
    }
    if ("outlineFirstLineEnabled" in obj) {
      const v = obj.outlineFirstLineEnabled;
      if (typeof v === "boolean") this.convenience.outlineFirstLineEnabled = v;
      else this.warnings.push(`outlineFirstLineEnabled 必须是 true/false（收到 ${JSON.stringify(v)}），已回退默认`);
    }
    if ("outlineFirstLineChars" in obj) {
      const v = obj.outlineFirstLineChars;
      if (typeof v === "number" && Number.isInteger(v) && v >= 1) this.convenience.outlineFirstLineChars = v;
      else this.warnings.push(`outlineFirstLineChars 必须是正整数（收到 ${JSON.stringify(v)}），已回退默认`);
    }
    if ("tagTokenizer" in obj) {
      const v = obj.tagTokenizer;
      if (v === "icu" || v === "jieba" || v === "auto") this.convenience.tagTokenizer = v;
      else
        this.warnings.push(`tagTokenizer 必须是 "icu"/"jieba"/"auto"（收到 ${JSON.stringify(v)}），已回退默认（icu）`);
    }
    if ("encodingDetector" in obj) {
      const v = obj.encodingDetector;
      if (v === "off" || v === "chardet" || v === "auto") this.convenience.encodingDetector = v;
      else
        this.warnings.push(
          `encodingDetector 必须是 "off"/"chardet"/"auto"（收到 ${JSON.stringify(v)}），已回退默认（off）`,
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
              `structureQuality.enabled 必须是 true/false（收到 ${JSON.stringify((rec as Record<string, unknown>).enabled)}），已回退默认（关）`,
            );
        }
      } else {
        this.warnings.push(
          'structureQuality 必须写成对象形态 { "enabled": true }（收到非对象值会被忽略），已回退默认（关）',
        );
      }
    }
  }
}
