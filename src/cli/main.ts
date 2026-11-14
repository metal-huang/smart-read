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
 */
import { writeFile } from "node:fs/promises";
import { displayPath } from "../envelope.js";
import { handleOutline, handleSection, handleSearch } from "../router.js";
import { Runtime } from "../runtime.js";
import { resolveTagTokenizer } from "../search/wordTokenizer.js";
import { UNVERIFIED_DOC_VERSION, type Envelope } from "../types.js";
import type { CliOptions } from "./args.js";
import { composeOutput, outlineWindowText, searchText, sectionText } from "./render.js";

/** 退出码三档（DESIGN §4「退出码与 -o」）。只有 `EXIT_USAGE` 被入口引用，另两档在本文件内判定 */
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
 * 输出落地：`-o` 给了就写文件（stdout 保持安静），否则进 stdout。
 * 写失败按环境错误处理（DESIGN §4：`-o` 写入失败走退出码 2），原因原样进 stderr。
 */
async function emit(
  text: string,
  outputPath: string | undefined,
): Promise<{ stdout: string; stderr: string[]; code: number }> {
  if (outputPath === undefined) return { stdout: text, stderr: [], code: EXIT_OK };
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

/** outline：打印目录行；截断时把续读游标报给 stderr（它不进 stdout——那是元数据） */
async function runOutline(options: { path: string; outputPath?: string }, rt: Runtime): Promise<CliRun> {
  const envelope = await handleOutline({ path: options.path }, rt);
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
  const out = await emit(composeOutput(window.text), options.outputPath);
  const stderr = [...out.stderr];
  if (window.truncated && window.nextFromLine !== null) {
    stderr.push(
      diag(
        `outline truncated; continue with outline_from_line=${window.nextFromLine} (the MCP tool takes the same cursor)`,
      ),
    );
  }
  return { stdout: out.stdout, stderr, code: out.code };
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
    return { stdout: "", stderr: [diag("internal error: section payload has no content text")], code: EXIT_USAGE };
  }
  const out = await emit(composeOutput(section.content), options.outputPath);
  const stderr = [...out.stderr];
  if (section.truncated && section.nextOffset !== null) {
    stderr.push(diag(`content truncated; continue with --content-offset ${section.nextOffset}`));
  }
  return { stdout: out.stdout, stderr, code: out.code };
}

/** search：打印命中清单；零命中走退出码 1（MCP 侧是成功响应，故按条数判而非按 error 判） */
async function runSearch(
  options: { path: string; query: string; limit?: number; context?: number; outputPath?: string },
  rt: Runtime,
): Promise<CliRun> {
  const envelope = await handleSearch(
    {
      path: options.path,
      query: options.query,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.context === undefined ? {} : { context: options.context }),
    },
    rt,
  );
  if (envelope.error !== undefined) {
    return { stdout: "", stderr: [errorLine(envelope)], code: codeForError(envelope) };
  }
  const found = searchText(envelope);
  if (found === null) {
    return { stdout: "", stderr: [diag("internal error: search payload has no results text")], code: EXIT_USAGE };
  }
  if (found.totalHits === 0) {
    return { stdout: "", stderr: [diag(`no hits for ${JSON.stringify(options.query)}`)], code: EXIT_NOT_FOUND };
  }
  const out = await emit(composeOutput(found.text), options.outputPath);
  const stderr = [...out.stderr];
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
 * 唯一必须在异步阶段补的是 tagTokenizer——tags 参与目录行渲染，CLI 若固定用 ICU 而用户配置了 jieba，
 * 同一份文档的目录行就会与 MCP 不一致，直接破坏验收 8 的全等断言。
 */
async function createRuntime(): Promise<Runtime> {
  const rt = new Runtime();
  const { tokenizer, warning } = await resolveTagTokenizer(rt.policy.convenience.tagTokenizer);
  rt.tagTokenizer = tokenizer;
  if (warning) process.stderr.write(`${diag(`config warning: ${warning}`)}\n`);
  return rt;
}

export async function runCli(options: CliOptions): Promise<CliRun> {
  const rt = await createRuntime();
  if (options.action === "outline") return runOutline(options, rt);
  if (options.action === "section") return runSection(options, rt);
  return runSearch(options, rt);
}
