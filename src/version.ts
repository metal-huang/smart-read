/**
 * 运行时版本号单一事实源（与 package.json version 同步）。
 *
 * 构建产物由 esbuild 通过 define 注入 package.json 的 version，运行期零磁盘读；
 * 开发/测试态（tsx / vitest 未经 esbuild）直接从仓根 package.json 读取。
 */
import { readFileSync } from "node:fs";

declare const __SMART_READ_VERSION__: string | undefined;

function readPackageVersion(): string {
  if (typeof __SMART_READ_VERSION__ === "string") return __SMART_READ_VERSION__;
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const pkg = JSON.parse(raw) as { version?: unknown };
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
}

export const PACKAGE_VERSION: string = readPackageVersion();
