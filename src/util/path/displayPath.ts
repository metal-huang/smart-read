/**
 * 路径印刷安全化（2026-10-05 反斜杠静默无响应条治本；2026-10-07 台账 P2 #16 补平台闸）：
 * 响应包装本体是 JSON，Windows 反斜杠路径经客户端解码后显示为单反斜杠，Agent 照抄回新请求就是非法
 * JSON 转义（\P、\.），SDK stdio 层 parse 失败且无法回响应。Node 在 Windows 接受正斜杠，等价。
 * 反斜杠在 POSIX 是合法文件名字符——`a\b.md` 转换后会错印成 `a/b.md`（响应包装正常、路径错误的安静
 * 失败），故只在 win32 转换，POSIX 原样印。platform 形参供测试两分支，缺省取运行时平台。
 */
export const displayPath = (p: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? p.replace(/\\/g, "/") : p;
