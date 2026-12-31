/**
 * 路径展示安全化：仅在 win32 将反斜杠转为正斜杠，避免调用方抄录单反斜杠触发 JSON 转义错误；
 * POSIX 下反斜杠为合法文件名字符，原样保留。platform 形参供测试覆盖两分支，缺省取运行时平台。
 */
export const displayPath = (p: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? p.replace(/\\/g, "/") : p;
