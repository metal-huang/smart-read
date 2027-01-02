/**
 * CLI 动作派发与退出码映射。
 *
 * 业务全部交给 `handleOutline` / `handleSection` / `handleSearch`——与 MCP 同一套 handler、
 * 同一份响应包装。CLI 只做三件事：解析参数、从响应里取目标文本、把成败翻译成退出码。
 *
 * CLI 只读，只往 stdout 输出，诊断走 stderr；存文件由调用方用 shell 重定向完成。
 *
 * 退出码三档：
 * - `0` 成功（含无标题结构等正常降级）：响应无 `error`，且搜索至少有一条命中。
 * - `1` 业务查无：章节找不到、行号越界、搜索无命中。
 * - `2` 用法或环境错误：参数不合法、文件不存在、不可读。
 *
 * 区分 1 与 2 的判据是响应里有没有 `doc_version`：戳在 ⇒ 文档已读到，失败发生在定位阶段，
 * 属业务查无；戳不在 ⇒ 文件没读成（不存在、非 Markdown、二进制、超限、白名单拒绝、打开失败），
 * 属环境错误。搜索零命中在 MCP 侧是成功响应（`total_hits: 0`），故按命中条数单独判定。
 *
 * 本模块只计算 `CliRun`，stdout/stderr 的写入统一由入口（`index.ts`）执行。
 */
import { resolve } from "node:path";
import { deliveryFactsOf, renderCliDiagnostics } from "../deliveryDiagnostics.js";
import { handleOutline, handleSection, handleSearch } from "../router.js";
import { Runtime } from "../runtime.js";
import { resolveTagTokenizer } from "../search/wordTokenizer.js";
import { resolveEncodingDetector } from "../pipeline/encodingDetector.js";
import { UNVERIFIED_DOC_VERSION, type Envelope } from "../types.js";
import type { CliOptions } from "./args.js";
import { adaptDiagForCli } from "./diag.js";
import { composeOutput, outlineWindowText, searchText, sectionText } from "./render.js";

/** 退出码三档 */
const EXIT_OK = 0;
const EXIT_NOT_FOUND = 1;
export const EXIT_USAGE = 2;

/** 一次运行的产物：stdout 文本 + stderr 诊断行 + 退出码。IO 由入口执行，本函数只算 */
export interface CliRun {
  stdout: string;
  stderr: string[];
  code: number;
}

/** 诊断行统一加前缀：stderr 里能与别的进程消息区分开，且不污染 stdout */
const diag = (message: string): string => `smart-read: ${message}`;

/**
 * 响应 → 退出码。`error` 在 ⇒ 看戳的有无（见文件头）；无 `error` 但有 `total_hits: 0`
 * 的搜索响应属业务查无，由调用方在拿到 SearchText 后另行判定（此处只管 error 一支）。
 */
function codeForError(envelope: Envelope): number {
  return envelope.doc_version === undefined ? EXIT_USAGE : EXIT_NOT_FOUND;
}

/** 为目标文件路径生成需原样保护的字面量形态（含原样、绝对路径与正斜杠显示形），防含空格路径被误改 */
function protectedPathsFor(inputPath: string): string[] {
  const abs = resolve(inputPath);
  return [inputPath, abs, abs.replace(/\\/g, "/")];
}

/** 业务失败或 payload 异常时的统一失败 CliRun 构造 */
const errorRun = (envelope: Envelope, protectedPaths: readonly string[]): CliRun => ({
  stdout: "",
  stderr: [diag(adaptDiagForCli(envelope.error ?? "the request failed", protectedPaths))],
  code: codeForError(envelope),
});

const internalErrorRun = (detail: string): CliRun => ({
  stdout: "",
  stderr: [diag(`internal error: ${detail}`)],
  code: EXIT_USAGE,
});

/**
 * notices 的选择性转发。
 *
 * MCP 的 notices 包含两类信息：
 * ① 本次请求未被原样满足或采用非 UTF-8 回退解码（截断续读、start_from_line 落进子节、
 *    content_offset 已到末尾、标题与行号漂移、outline 只剩信封、children 清单被截短、
 *    非 UTF-8 编码解码回退/BOM 转换）——需在 stderr 告知用户。
 * ② 解释呈现形态（目录格式说明、tags 截断说明、search 方法说明、命中行省略号说明）——
 *    面向 MCP Agent，终端上属噪声，不转发。
 *
 * 按关键词白名单筛选，与退出码互补：退出码表达成败，notice 表达"成功但不完整或经过回退解码"。
 */
const NOTICE_MARKERS: readonly string[] = [
  "truncated",
  "were omitted",
  "was omitted",
  "is outside",
  "falls in child section",
  "does not match",
  "Already at the end",
  "no content remains",
  "no content returned",
  "beyond the final outline entry",
  "only the envelope",
  "content was read anyway",
  "Precedence",
  "takes precedence",
  "File was not valid UTF-8;",
  "File decoded from ",
];

const isActionableNotice = (notice: string): boolean =>
  !notice.startsWith("Search line presentation:") &&
  !notice.startsWith("Frontmatter fields") &&
  NOTICE_MARKERS.some((m) => notice.includes(m));

/** 取本响应里需要告知用户的 notice，并改写为 CLI 语法；截断/裁剪类诊断直接由交付事实渲染。 */
function actionableNotices(envelope: Envelope, protectedPaths: readonly string[]): string[] {
  const fromFacts = renderCliDiagnostics(deliveryFactsOf(envelope)).map(diag);
  const legacy = (envelope.notices ?? [])
    .filter(isActionableNotice)
    .map((n) => diag(adaptDiagForCli(n, protectedPaths)));
  return [...fromFacts, ...legacy];
}

/** 交付纯函数：把正文文本交给入口写 stdout */
const emit = (text: string): { stdout: string; stderr: string[]; code: number } => ({
  stdout: text,
  stderr: [],
  code: EXIT_OK,
});

/** outline：打印目录行；续读游标与可操作 notice 走 stderr（不污染 stdout） */
async function runOutline(
  options: {
    path: string;
    outlineFromLine?: number;
    docVersion?: string;
  },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleOutline(
    {
      path: options.path,
      ...(options.outlineFromLine === undefined ? {} : { outline_from_line: options.outlineFromLine }),
      ...(options.docVersion === undefined ? {} : { doc_version: options.docVersion }),
    },
    rt,
  );
  const protectedPaths = protectedPathsFor(options.path);
  if (envelope.error !== undefined) return errorRun(envelope, protectedPaths);
  const window = outlineWindowText(envelope);
  if (window === null) return internalErrorRun("outline payload has no structure.outline text");
  const out = emit(composeOutput(window.text));
  const stderr = [...out.stderr, ...actionableNotices(envelope, protectedPaths)];
  if (window.truncated && window.nextFromLine !== null) {
    // 续读必须同时携带游标与版本戳，与 MCP outline_from_line 的成对约束一致，确保提示可直接照抄执行
    stderr.push(diag(continuationHint(options.path, window.nextFromLine, envelope.doc_version)));
  }
  return { stdout: out.stdout, stderr, code: out.code };
}

/** 可照抄的续读命令（值加引号：路径与戳都可能含 shell 敏感字符） */
function continuationHint(path: string, fromLine: number, docVersion: string | undefined): string {
  const stamp = docVersion === undefined ? "" : ` --doc-version ${JSON.stringify(docVersion)}`;
  return `outline truncated; continue with --outline-from-line ${fromLine}${stamp} (path ${JSON.stringify(path)})`;
}

/** section：打印正文；截断时把续读偏移报给 stderr，退出码仍为 0 */
async function runSection(
  options: {
    path: string;
    heading?: string;
    sectionLine?: number;
    depth?: number;
    contentOffset?: number;
    startFromLine?: number;
  },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleSection(
    {
      path: options.path,
      // CLI 无上一响应可回传，使用显式哨兵读当前磁盘文件并跳过版本比对
      doc_version: UNVERIFIED_DOC_VERSION,
      ...(options.heading === undefined ? {} : { heading: options.heading }),
      ...(options.sectionLine === undefined ? {} : { section_line: options.sectionLine }),
      ...(options.depth === undefined ? {} : { depth: options.depth }),
      ...(options.contentOffset === undefined ? {} : { content_offset: options.contentOffset }),
      ...(options.startFromLine === undefined ? {} : { start_from_line: options.startFromLine }),
    },
    rt,
  );
  const protectedPaths = protectedPathsFor(options.path);
  if (envelope.error !== undefined) return errorRun(envelope, protectedPaths);
  const section = sectionText(envelope);
  if (section === null) return internalErrorRun("section payload has no content text");
  const out = emit(composeOutput(section.content));
  const stderr = [...out.stderr, ...actionableNotices(envelope, protectedPaths)];
  if (section.truncated && section.nextOffset !== null) {
    stderr.push(diag(`content truncated; continue with --content-offset ${section.nextOffset}`));
  }
  return { stdout: out.stdout, stderr, code: out.code };
}

/** search：打印命中清单；零命中走退出码 1（MCP 侧是成功响应，故按条数判而非按 error 判） */
async function runSearch(
  options: {
    path: string;
    query: string;
    limit?: number;
    context?: number;
    caseSensitive?: boolean;
    rank?: "bm25" | "structure";
  },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleSearch(
    {
      path: options.path,
      query: options.query,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.context === undefined ? {} : { context: options.context }),
      ...(options.caseSensitive === undefined ? {} : { case_sensitive: options.caseSensitive }),
      ...(options.rank === undefined ? {} : { rank: options.rank }),
    },
    rt,
  );
  const protectedPaths = protectedPathsFor(options.path);
  if (envelope.error !== undefined) return errorRun(envelope, protectedPaths);
  const found = searchText(envelope);
  if (found === null) return internalErrorRun("search payload has no results text or hit counts");
  if (found.totalHits === 0) {
    return { stdout: "", stderr: [diag(`no hits for ${JSON.stringify(options.query)}`)], code: EXIT_NOT_FOUND };
  }
  const out = emit(composeOutput(found.text));
  const stderr = [...out.stderr, ...actionableNotices(envelope, protectedPaths)];
  return { stdout: out.stdout, stderr, code: out.code };
}

/**
 * 运行态：与 MCP 入口共享同一套 Runtime（同一配置读取与解析缓存语义）。
 *
 * `tagTokenizer` 仅在 outline 与 search 时按配置解析（tags 参与目录行与命中锚点渲染）；
 * section 只交付正文不碰 tags，避免承担可选分词器的词典加载开销，沿用内置 ICU 即可。
 */
async function createRuntime(needsTagTokenizer: boolean): Promise<{ rt: Runtime; warnings: string[] }> {
  const rt = new Runtime();
  const warnings: string[] = [];
  for (const w of rt.policy.warnings) {
    warnings.push(diag(`config warning: ${w} (${rt.policy.configPath})`));
  }
  // 编码探测器采用动态 import，须在异步入口且首个请求前回填；三个动作都要解码
  const encoding = await resolveEncodingDetector(rt.policy.convenience.encodingDetector);
  rt.encodingDetector = encoding.detector;
  if (encoding.warning) warnings.push(diag(`config warning: ${encoding.warning}`));
  if (needsTagTokenizer) {
    const { tokenizer, warning } = await resolveTagTokenizer(rt.policy.convenience.tagTokenizer);
    rt.tagTokenizer = tokenizer;
    if (warning) warnings.push(diag(`config warning: ${warning}`));
  }
  return { rt, warnings };
}

export async function runCli(options: CliOptions): Promise<CliRun> {
  const needsTags = options.action !== "section";
  const { rt, warnings } = await createRuntime(needsTags);
  const run =
    options.action === "outline"
      ? await runOutline(options, rt)
      : options.action === "section"
        ? await runSection(options, rt)
        : await runSearch(options, rt);
  // 配置提醒排在业务诊断之前：它解释的是"为什么行为可能和你配的不一样"
  return { ...run, stderr: [...warnings, ...run.stderr] };
}
