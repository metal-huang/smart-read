/**
 * CLI 动作派发与退出码映射（DESIGN 20261114_配套CLI与MCP能力对齐 §4）。
 *
 * 业务全部交给 `handleOutline` / `handleSection` / `handleSearch`——与 MCP 同一套 handler、
 * 同一份响应包装。CLI 只做三件事：解析参数、从响应里取那段文本、把成败翻译成退出码。
 * **不复制业务逻辑**（§5.2），也不为 CLI 改现有模块接口（§5.3）。
 *
 * ## 退出码判定
 *
 * `0` 成功（含"文件没有标题结构"这类正常降级）：响应无 `error`，且搜索至少有一条命中。
 * `1` 业务查无：章节找不到、行号越界、搜索无命中。
 * `2` 用法或环境错误：参数不合法、文件不存在、不可读、`-o` 写入失败。
 *
 * 区分 1 与 2 的判据是响应里**有没有 `doc_version`**，这是 MCP 现成的语义（PRD §4.2：
 * 「拒读/查无文件等无文档可戳的响应包装没有戳」）：戳在 ⇒ 文档已读到，失败发生在定位阶段，
 * 属业务查无；戳不在 ⇒ 文件根本没读成（不存在、非 Markdown、二进制、超限、白名单拒绝、
 * 打开失败），属环境错误。用这一条而不是猜错误文案，是因为文案会改、戳的有无是契约。
 *
 * 搜索的"无命中"不是 `error` 响应（MCP 侧是成功响应 + `total_hits: 0`），故单独判条数。
 *
 * ## 诊断全部经返回值，不直接写流（2026-11-14 审查返修）
 *
 * 本模块只算 `CliRun`，stdout/stderr 的写入由入口（`index.ts`）执行。
 * 早期版本在 `createRuntime()` 里直接 `process.stderr.write`，那让 in-process 调用看不到那条诊断，
 * 也把"IO 在入口"的约定打了个洞。
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { displayPath } from "../envelope.js";
import { identityKey } from "../pathIdentity.js";
import { handleOutline, handleSection, handleSearch } from "../router.js";
import { Runtime } from "../runtime.js";
import { resolveTagTokenizer } from "../search/wordTokenizer.js";
import { resolveEncodingDetector } from "../pipeline/encodingDetector.js";
import { UNVERIFIED_DOC_VERSION, type Envelope } from "../types.js";
import type { CliOptions } from "./args.js";
import { composeOutput, outlineWindowText, searchText, sectionText } from "./render.js";

/** 退出码三档（DESIGN §4「退出码与 -o」） */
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

/** 业务失败原因的 stderr 单行化：`error` 本身已是一句人话，不套 JSON、不加字段名 */
function errorLine(envelope: Envelope): string {
  return diag(envelope.error ?? "the request failed");
}

/**
 * notices 的**选择性**转发（2026-11-14 审查返修）。
 *
 * MCP 的 notices 里混着两类东西：
 * ① **本次请求未被原样满足**——内容没交付或没按请求交付（截断续读、start_from_line 落进子节、
 *    content_offset 已到末尾、标题与行号漂移、outline 只剩信封、children 清单被截短）。
 *    这类是"你拿到的东西和你要的不一样"，在终端上必须说，否则用户以为自己拿到了全部。
 * ② **解释呈现形态**——目录格式说明、tags 截断说明、search 方法说明、命中行省略号说明。
 *    这类在 MCP 里是为了让 Agent 少一轮试错；终端上它们是纯噪声，转发就是破坏"stdout 只放内容"。
 *
 * 故按关键词白名单筛，不做无差别转发。白名单取的是"未交付/未按原样"语义，
 * 与 §4 的三档退出码互补：退出码说成败，notice 说"成功了但不完整"。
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
];

const isActionableNotice = (notice: string): boolean => NOTICE_MARKERS.some((m) => notice.includes(m));

/** 取本响应里"请求未被原样满足"类的 notice */
function actionableNotices(envelope: Envelope): string[] {
  return (envelope.notices ?? []).filter(isActionableNotice).map((n) => diag(n));
}

/**
 * `-o` 的目标不得是正在读的源文件（2026-11-14 审查返修）。
 * `smart-read doc.md "Section" -o doc.md` 否则会把源 Markdown 静默替换成该节文本——数据丢失。
 * 比对走 `identityKey`（拆符号链接 + Windows 大小写/斜杠归一），
 * 因为 `-o ./Doc.MD` 与 `-o doc.md` 在 NTFS 上是同一个文件。
 */
function outputCollidesWithInput(inputPath: string, outputPath: string): boolean {
  return identityKey(resolve(inputPath)) === identityKey(resolve(outputPath));
}

/**
 * 输出落地：`-o` 给了就写文件（stdout 保持安静），否则进 stdout。
 * 写失败按环境错误处理（DESIGN §4：`-o` 写入失败走退出码 2），原因原样进 stderr。
 */
async function emit(
  text: string,
  inputPath: string,
  outputPath: string | undefined,
): Promise<{ stdout: string; stderr: string[]; code: number }> {
  if (outputPath === undefined) return { stdout: text, stderr: [], code: EXIT_OK };
  if (outputCollidesWithInput(inputPath, outputPath)) {
    return {
      stdout: "",
      stderr: [
        diag(
          `refusing to overwrite the source document: -o ${displayPath(outputPath)} is the file being read. Write to a different path`,
        ),
      ],
      code: EXIT_USAGE,
    };
  }
  try {
    await writeFile(outputPath, text, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      stdout: "",
      stderr: [diag(`cannot write ${displayPath(outputPath)}: ${reason}`)],
      code: EXIT_USAGE,
    };
  }
  return { stdout: "", stderr: [], code: EXIT_OK };
}

/** outline：打印目录行；续读游标与未满足类 notice 走 stderr（它们不进 stdout——那是元数据） */
async function runOutline(
  options: {
    path: string;
    outlineFromLine?: number;
    docVersion?: string;
    frontmatterRaw?: boolean;
    outputPath?: string;
  },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleOutline(
    {
      path: options.path,
      ...(options.outlineFromLine === undefined ? {} : { outline_from_line: options.outlineFromLine }),
      ...(options.docVersion === undefined ? {} : { doc_version: options.docVersion }),
      // DESIGN 20261116：--frontmatter-raw 与 MCP 的 frontmatter_raw 同义（出现即 true，缺省 false）
      ...(options.frontmatterRaw === undefined ? {} : { frontmatter_raw: options.frontmatterRaw }),
    },
    rt,
  );
  if (envelope.error !== undefined) {
    return { stdout: "", stderr: [errorLine(envelope)], code: codeForError(envelope) };
  }
  const window = outlineWindowText(envelope);
  if (window === null) {
    return {
      stdout: "",
      stderr: [diag("internal error: outline payload has no structure.outline text")],
      code: EXIT_USAGE,
    };
  }
  const out = await emit(composeOutput(window.text), options.path, options.outputPath);
  const stderr = [...out.stderr, ...actionableNotices(envelope)];
  if (window.truncated && window.nextFromLine !== null) {
    // 续读必须同时给游标与戳：MCP 的 outline schema 对 outline_from_line 挂了「doc_version 必填」
    // 的 refine，只给游标会吃 -32602。所以这条指引把两个值都印全——印一条照抄就失败的指引
    // 等于把用户推去撞墙（2026-11-14 审查返修：原文只印了游标，实测照抄退出码 2）。
    stderr.push(diag(continuationHint(options.path, window.nextFromLine, envelope.doc_version)));
  }
  return { stdout: out.stdout, stderr, code: out.code };
}

/** 可照抄的续读命令（值加引号：路径与戳都可能含 shell 敏感字符） */
function continuationHint(path: string, fromLine: number, docVersion: string | undefined): string {
  const stamp = docVersion === undefined ? "" : ` --doc-version ${JSON.stringify(docVersion)}`;
  return `outline truncated; continue with --outline-from-line ${fromLine}${stamp} (path ${JSON.stringify(path)})`;
}

/** section：打印正文；截断时把 content_offset 报给 stderr，退出码仍是 0（DESIGN §4.3） */
async function runSection(
  options: {
    path: string;
    heading?: string;
    sectionLine?: number;
    depth?: number;
    contentOffset?: number;
    startFromLine?: number;
    outputPath?: string;
  },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleSection(
    {
      path: options.path,
      // CLI 没有"上一响应"可回传，走 MCP 已有的显式哨兵：读当前磁盘文件、跳过版本比对。
      // 这是唯一合法的无戳入口（2026-11-13 裁定），不是绕过校验的私开通道。
      doc_version: UNVERIFIED_DOC_VERSION,
      ...(options.heading === undefined ? {} : { heading: options.heading }),
      ...(options.sectionLine === undefined ? {} : { section_line: options.sectionLine }),
      ...(options.depth === undefined ? {} : { depth: options.depth }),
      ...(options.contentOffset === undefined ? {} : { content_offset: options.contentOffset }),
      ...(options.startFromLine === undefined ? {} : { start_from_line: options.startFromLine }),
    },
    rt,
  );
  if (envelope.error !== undefined) {
    return { stdout: "", stderr: [errorLine(envelope)], code: codeForError(envelope) };
  }
  const section = sectionText(envelope);
  if (section === null) {
    return {
      stdout: "",
      stderr: [diag("internal error: section payload has no content text")],
      code: EXIT_USAGE,
    };
  }
  const out = await emit(composeOutput(section.content), options.path, options.outputPath);
  const stderr = [...out.stderr, ...actionableNotices(envelope)];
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
    outputPath?: string;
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
    },
    rt,
  );
  if (envelope.error !== undefined) {
    return { stdout: "", stderr: [errorLine(envelope)], code: codeForError(envelope) };
  }
  const found = searchText(envelope);
  if (found === null) {
    return {
      stdout: "",
      stderr: [diag("internal error: search payload has no results text or hit counts")],
      code: EXIT_USAGE,
    };
  }
  if (found.totalHits === 0) {
    return { stdout: "", stderr: [diag(`no hits for ${JSON.stringify(options.query)}`)], code: EXIT_NOT_FOUND };
  }
  const out = await emit(composeOutput(found.text), options.path, options.outputPath);
  const stderr = [...out.stderr, ...actionableNotices(envelope)];
  if (found.truncated) {
    stderr.push(
      diag(
        `${found.totalHits} hits found, ${found.shownHits} printed; narrow the query or use --limit to see the rest`,
      ),
    );
  }
  return { stdout: out.stdout, stderr, code: out.code };
}

/**
 * 运行态：与 MCP 入口同一套 Runtime（同一个配置读取、同一个解析缓存语义）。
 *
 * `tagTokenizer` 按配置解析，但**只有 outline 与 search 需要**（tags 参与目录行与命中锚点渲染）。
 * section 只交付正文，不碰 tags，故不为它付 jieba 的词典加载成本——那是一次同步的词典初始化，
 * 在大文档上可感知（2026-11-14 审查返修）。不加载时 `Runtime` 自带的内置 ICU 足够。
 */
async function createRuntime(needsTagTokenizer: boolean): Promise<{ rt: Runtime; warnings: string[] }> {
  const rt = new Runtime();
  const warnings: string[] = [];
  // 编码探测器（DESIGN 20261116 §四-4）：chardet 探测是动态 import，只能在异步入口做，且首个请求前回填。
  // 三个动作都要解码，故无论 action 都解析；显式 chardet 不可用的回退在此点名。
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
