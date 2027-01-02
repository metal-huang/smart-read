/**
 * AST/词法级 eslint-disable 注释审计器（/correct 第二批）：
 * 直接复用 ESLint 同源的 `typescript-eslint` parser 提取源码中的全部真实注释 token，
 * 避免正则行扫把字符串/模板/正则字面量里的 "eslint-disable" 误判为指令，
 * 同时捕获多行块注释（`/*\n eslint-disable\n *\/`）并覆盖 src/tests/bench/tools/gate 五个目录。
 */
import tseslint from "typescript-eslint";

const DIRECTIVE_RE = /^\s*eslint-disable(?:-next-line|-line)?(?=\s|$)([\s\S]*)$/;

/**
 * 判定单条真实注释体是否违反豁免纪律（必须点名规则且带 `--` 理由）。
 * @param {string} commentValue 不含 `//` 或 `/* *\/` 外壳的注释正文
 * @returns {string | null}
 */
export function classifyDisableComment(commentValue) {
  const m = DIRECTIVE_RE.exec(commentValue);
  if (!m) return null;
  const rest = m[1] ?? "";
  const rulesPart = rest.split("--")[0].trim();
  if (!rulesPart) return "未点名规则的 blanket disable";
  if (!/--\s*\S/.test(rest)) return "豁免未写理由";
  return null;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * 审计单份源码字符串中的所有真实注释。语法解析失败时直接报出违规，绝不静默放行。
 * @param {string} sourceText
 * @param {string} [filePath]
 * @returns {Array<{ line: number, reason: string, snippet: string }>}
 */
export function auditDisableCommentsInSource(sourceText, filePath = "file.ts") {
  let parsed;
  try {
    const parseFn = tseslint.parser.parseForESLint ?? tseslint.parser.parse;
    const res = parseFn(sourceText, {
      comment: true,
      loc: true,
      filePath,
    });
    parsed = res?.ast ?? res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return [{ line: 1, reason: `语法解析失败，无法审计 disable 注释：${msg}`, snippet: "" }];
  }
  const violations = [];
  for (const comment of parsed.comments ?? []) {
    const reason = classifyDisableComment(comment.value);
    if (!reason) continue;
    const raw = comment.type === "Line" ? `//${comment.value}` : `/*${comment.value}*/`;
    violations.push({
      line: comment.loc?.start?.line ?? 1,
      reason,
      snippet: raw.replace(/\s+/g, " ").trim(),
    });
  }
  return violations;
}

/**
 * 先以严格 UTF-8 解码原始字节（防止非法字节被静默替换为 U+FFFD），再跑 AST 注释审计。
 * @param {Uint8Array} bytes
 * @param {string} [filePath]
 * @returns {Array<{ line: number, reason: string, snippet: string }>}
 */
export function auditDisableCommentsInBuffer(bytes, filePath = "file.ts") {
  let text;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return [{ line: 1, reason: `文件包含非法 UTF-8 字节序列：${msg}`, snippet: "" }];
  }
  return auditDisableCommentsInSource(text, filePath);
}
