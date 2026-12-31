/**
 * 访问边界单测（设计 M2.5 §7.3 G2/G3 + 裁定 5）：配置文件载体、安全项 fail-closed /
 * 便利项回退、realpath 防符号链接逃逸、Windows 大小写与分隔符归一。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../../src/config.js";
import { AccessPolicy, expandHome } from "../../src/accessPolicy.js";
import { canonicalize } from "../../src/pathIdentity.js";
import { expectDisplayPath } from "../helpers/paths.js";

const TMP = resolve(fileURLToPath(new URL("../.tmp/policy/", import.meta.url)));
const ALLOWED = join(TMP, "allowed");
const OUTSIDE = join(TMP, "outside");
const FAKE_HOME = join(TMP, "fake-home");
const FAKE_HOME_ALLOWED = join(FAKE_HOME, "docs");
const CONF = (name: string, body: string): string => {
  mkdirSync(TMP, { recursive: true });
  const p = join(TMP, `${name}.json`);
  writeFileSync(p, body, "utf8");
  return p;
};

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(ALLOWED, { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });
  mkdirSync(FAKE_HOME_ALLOWED, { recursive: true });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("G3 配置文件发现", () => {
  it("无配置文件 ⇒ 全放行，大小上限取代码内默认", () => {
    const p = new AccessPolicy(join(TMP, "does-not-exist.json"));
    expect(p.checkPath("/any/where/doc.md")).toBeUndefined();
    expect(p.checkPath(OUTSIDE + "/x.md")).toBeUndefined();
    expect(p.maxFileSizeBytes).toBe(CONFIG.maxFileSizeBytes);
  });

  it("配置里没写 allowedDirs 也仍是全放行（只调大小上限是合法用法）", () => {
    const p = new AccessPolicy(CONF("size-only", JSON.stringify({ maxFileSizeBytes: 1234 })));
    expect(p.checkPath("/anywhere.md")).toBeUndefined();
    expect(p.maxFileSizeBytes).toBe(1234);
  });

  it("默认大小上限＝2 MiB（2026-09-22 复核期裁定，由 20 MiB 收紧；再调须走裁定）", () => {
    expect(CONFIG.maxFileSizeBytes).toBe(2 * 1024 * 1024);
  });
});

describe("G3 白名单生效", () => {
  const p = new AccessPolicy(CONF("allow", JSON.stringify({ allowedDirs: [ALLOWED] })));

  it("白名单内放行、外部拒绝且原因带 realpath 后的路径与配置文件位置", () => {
    expect(p.checkPath(join(ALLOWED, "a.md"))).toBeUndefined();
    const denied = p.checkPath(join(OUTSIDE, "b.md"));
    expect(denied).toBeDefined();
    expect(denied).toContain("outside the allowlist");
    // 2026-10-09 台账 P2尾巴③：被拒路径、realpath 结果、配置文件位置三处都过 displayPath（win32 不裸印反斜杠）
    expectDisplayPath(denied!, join(OUTSIDE, "b.md"));
    expectDisplayPath(denied!, canonicalize(join(OUTSIDE, "b.md")));
    expectDisplayPath(denied!, p.configPath);
  });

  it("空数组是「收紧到零目录」而非「没配置」", () => {
    const none = new AccessPolicy(CONF("empty-allow", JSON.stringify({ allowedDirs: [] })));
    expect(none.checkPath(join(ALLOWED, "a.md"))).toContain("outside the allowlist");
  });

  it("嵌套子目录在允许范围内；`..` 回退不能越界", () => {
    const nested = new AccessPolicy(CONF("allow-nested", JSON.stringify({ allowedDirs: [ALLOWED] })));
    expect(nested.checkPath(join(ALLOWED, "deep", "sub", "x.md"))).toBeUndefined();
    expect(nested.checkPath(join(ALLOWED, "..", "outside", "x.md"))).toContain("outside the allowlist");
  });

  /** Windows 非管理员且未开开发者模式时建不出符号链接：显式跳过，不伪装通过 */
  const canLink = (() => {
    try {
      symlinkSync(OUTSIDE, join(ALLOWED, "probe-target"), "junction");
      return true;
    } catch {
      return false;
    }
  })();

  it.runIf(canLink)("符号链接逃逸被 realpath 拆穿", () => {
    const linkDir = join(ALLOWED, "link-out");
    symlinkSync(OUTSIDE, linkDir, "junction");
    expect(p.checkPath(join(linkDir, "secret.md"))).toContain("outside the allowlist");
  });

  it("路径写法变体（大小写 / 正反斜杠 / 冗余分隔符）不放过也不误拒", () => {
    const variants = [join(ALLOWED, "a.md"), join(ALLOWED, "", "a.md"), resolve(ALLOWED, "./a.md")];
    for (const v of variants) expect(p.checkPath(v)).toBeUndefined();
    if (process.platform === "win32") {
      expect(p.checkPath(join(ALLOWED.toUpperCase(), "A.MD"))).toBeUndefined();
    }
  });
});

describe("失效方向：安全项 fail-closed，便利项回退", () => {
  it("JSON 语法错 ⇒ 任何路径都被拒，原因点名配置文件与 fail-closed", () => {
    const p = new AccessPolicy(CONF("broken", `{ "allowedDirs": [`));
    const denied = p.checkPath("/anything.md");
    expect(denied).toContain("cannot be interpreted");
    expect(denied).toContain("fail-closed");
    expectDisplayPath(denied!, p.configPath);
  });

  it.each([
    ["顶层不是对象", "[1,2,3]"],
    ["allowedDirs 类型错", '{"allowedDirs": "/tmp"}'],
    ["allowedDirs 含空串", '{"allowedDirs": ["  "]}'],
    ["大小上限非正整数", '{"maxFileSizeBytes": 0}'],
    ["大小上限是字符串", '{"maxFileSizeBytes": "10MB"}'],
  ])("安全字段异常 ⇒ fail-closed：%s", (_label, body) => {
    const p = new AccessPolicy(CONF(`bad-${Math.random().toString(36).slice(2, 8)}`, body));
    expect(p.checkPath("/anything.md")).toContain("cannot be interpreted");
  });

  it("便利字段解读正确：telemetry / outlineFirstLineEnabled / outlineFirstLineChars / tagTokenizer / structureQuality", () => {
    const p = new AccessPolicy(
      CONF(
        "convenience",
        JSON.stringify({
          telemetry: { enabled: true },
          outlineFirstLineEnabled: true,
          outlineFirstLineChars: 60,
          tagTokenizer: "jieba",
          structureQuality: { enabled: true },
        }),
      ),
    );
    expect(p.convenience.telemetryEnabled).toBe(true);
    expect(p.convenience.outlineFirstLineEnabled).toBe(true);
    expect(p.convenience.outlineFirstLineChars).toBe(60);
    expect(p.convenience.tagTokenizer).toBe("jieba");
    expect(p.convenience.structureQualityEnabled).toBe(true);
    expect(p.warnings).toEqual([]); // 形态全对 ⇒ 无提醒
  });

  it("便利字段缺失时保持 CONFIG 默认（structureQuality 实验特性默认关，2026-10-16）", () => {
    const p = new AccessPolicy(CONF("no-convenience", JSON.stringify({ allowedDirs: [ALLOWED] })));
    expect(p.convenience.telemetryEnabled).toBe(false);
    expect(p.convenience.outlineFirstLineEnabled).toBe(CONFIG.outlineFirstLineEnabled);
    expect(p.convenience.outlineFirstLineChars).toBe(CONFIG.outlineFirstLineChars);
    expect(p.convenience.tagTokenizer).toBe("icu");
    expect(p.convenience.structureQualityEnabled).toBe(false);
    expect(p.warnings).toEqual([]); // 没写不是写错，不点名
  });

  it.each([
    ["telemetry 是 string", '{"telemetry": "yes"}'],
    ["telemetry 是 number", '{"telemetry": 1}'],
    ["telemetry 是 boolean（§三-7 高发形态）", '{"telemetry": true}'],
    ["telemetry.enabled 是 string", '{"telemetry": {"enabled": "true"}}'],
    ["outlineFirstLineEnabled 是 string", '{"outlineFirstLineEnabled": "true"}'],
    ["outlineFirstLineChars 是 0", '{"outlineFirstLineChars": 0}'],
    ["outlineFirstLineChars 是负数", '{"outlineFirstLineChars": -5}'],
    ["outlineFirstLineChars 是小数", '{"outlineFirstLineChars": 1.5}'],
    ["outlineFirstLineChars 是 string", '{"outlineFirstLineChars": "60"}'],
    ["tagTokenizer 是 boolean", '{"tagTokenizer": true}'],
    ["tagTokenizer 是未知取值", '{"tagTokenizer": "viterbi"}'],
    ["encodingDetector 是 boolean", '{"encodingDetector": true}'],
    ["encodingDetector 是未知取值", '{"encodingDetector": "utf8"}'],
    ["structureQuality 是 string", '{"structureQuality": "on"}'],
    ["structureQuality.enabled 是 string", '{"structureQuality": {"enabled": "true"}}'],
  ])("便利字段类型错 ⇒ 回退默认且记英文提醒：%s", (_label, body) => {
    const p = new AccessPolicy(CONF(`bad-conv-${Math.random().toString(36).slice(2, 8)}`, body));
    expect(p.convenience.telemetryEnabled).toBe(false);
    expect(p.convenience.outlineFirstLineEnabled).toBe(CONFIG.outlineFirstLineEnabled);
    expect(p.convenience.outlineFirstLineChars).toBe(CONFIG.outlineFirstLineChars);
    expect(p.convenience.tagTokenizer).toBe("icu");
    expect(p.convenience.encodingDetector).toBe("off");
    // 回退默认 ≠ 无声：warnings 必须点名字段与收到的值，且统一英文
    expect(p.warnings.length).toBeGreaterThanOrEqual(1);
    expect(p.warnings[0]).toContain("falling back to default");
    expect(p.warnings[0]).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("安全字段出错时便利字段不被解读（配置不可信 ⇒ 不开便利开关）", () => {
    const p = new AccessPolicy(
      CONF("sec-err-with-conv", JSON.stringify({ allowedDirs: "/not-array", telemetry: { enabled: true } })),
    );
    expect(p.checkPath("/anything.md")).toContain("cannot be interpreted");
    expect(p.convenience.telemetryEnabled).toBe(false);
  });

  it("未知字段不牵连读取", () => {
    const p = new AccessPolicy(CONF("future", JSON.stringify({ whatever: [1, 2] })));
    expect(p.checkPath("/anything.md")).toBeUndefined();
    expect(p.maxFileSizeBytes).toBe(CONFIG.maxFileSizeBytes);
  });
});

describe("allowedDirs 波浪号展开（2026-10-06 拍板：只展开，不报错）", () => {
  it.each([
    ["~/docs", join(FAKE_HOME, "docs")],
    ["~\\docs", join(FAKE_HOME, "docs")], // Windows 风格分隔符同样认
    ["~", FAKE_HOME], // 恰好一个波浪号 = 主目录本身
    ["~/", FAKE_HOME],
  ])("expandHome 展开：%s", (input, expected) => {
    expect(expandHome(input, FAKE_HOME)).toBe(expected);
  });

  it.each([
    ["~user/docs"], // 具名用户写法不展开
    ["$HOME/docs"], // 环境变量写法不展开
    ["%USERPROFILE%\\docs"], // Windows 环境变量写法不展开
    ["docs/~/sub"], // 波浪号不在开头不展开
    [ALLOWED], // 普通绝对路径原样通过
  ])("expandHome 不展开也不报错：%s", (input) => {
    expect(expandHome(input, FAKE_HOME)).toBe(input);
  });

  /** 走真策略链路，homedir 用 env 替身（POSIX 读 HOME、Windows 读 USERPROFILE），不碰执行机真家目录 */
  const withFakeHome = (dirs: string[]): AccessPolicy => {
    vi.stubEnv("HOME", FAKE_HOME);
    vi.stubEnv("USERPROFILE", FAKE_HOME);
    try {
      return new AccessPolicy(
        CONF(`tilde-${Math.random().toString(36).slice(2, 8)}`, JSON.stringify({ allowedDirs: dirs })),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it("「~/docs」放行主目录下该目录内的文件，外部仍拒", () => {
    const p = withFakeHome(["~/docs"]);
    expect(p.checkPath(join(FAKE_HOME_ALLOWED, "a.md"))).toBeUndefined();
    expect(p.checkPath(join(OUTSIDE, "b.md"))).toContain("outside the allowlist");
  });

  it("恰好「~」放行整个主目录", () => {
    const p = withFakeHome(["~"]);
    expect(p.checkPath(join(FAKE_HOME, "anywhere", "a.md"))).toBeUndefined();
    expect(p.checkPath(join(OUTSIDE, "b.md"))).toContain("outside the allowlist");
  });

  it("「~user」不展开：静默不生效方向是 fail-closed（拒一切），不误放行", () => {
    const p = withFakeHome(["~user"]);
    expect(p.checkPath(join(FAKE_HOME_ALLOWED, "a.md"))).toContain("outside the allowlist");
    expect(p.checkPath(join(ALLOWED, "a.md"))).toContain("outside the allowlist");
  });
});
