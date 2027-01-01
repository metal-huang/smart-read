/** 三个阅读工具共用的文档加载、解析缓存与失败响应编排。 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CONFIG } from "../config.js";
import {
  frontmatterRawHint,
  frontmatterTruncatedHint,
  makeEnvelope,
  outlineHint,
  searchHint,
  sectionRetryHint,
} from "../envelope.js";
import type { MetricsSink } from "../metrics.js";
import { identityFromStat } from "../pathIdentity.js";
import { echoTitle } from "../pipeline/headingMatch.js";
import { detect } from "../pipeline/formatDetector.js";
import { decodeBytes, sniffBom } from "../pipeline/textDecoder.js";
import { buildLineStarts, indexSections } from "../pipeline/sectionIndexer.js";
import { renderOutline } from "../pipeline/outlineRender.js";
import { parseStructure } from "../pipeline/structureParser.js";
import { scoreStructure } from "../pipeline/structureScorer.js";
import type { PathAnchor } from "../roots.js";
import type { Runtime } from "../runtime.js";
import { buildSearchIndex, ensureSearchTerms, ensureWordTerms } from "../search/searchIndex.js";
import { buildAllTags } from "../search/outlineTags.js";
import { makeDocVersion, parseCacheKey, parsedWeight } from "../session/parseCache.js";
import { displayPath } from "../util/path/displayPath.js";
import { stripHeadingHashes } from "../util/text/stripHeadingHashes.js";
import type { Envelope, IndexedNode, ParsedDoc, RenderedOutline, StructureLevel, ToolName } from "../types.js";

/** 主题线索：首个根标题纯文本（剥 "# " 前缀），无标题或降级文档用文件名 */
function deriveTitle(roots: IndexedNode[], absPath: string, structureLevel: StructureLevel): string {
  // 降级/纯文本的根条目是自动生成的段落组标签，不能冒充文档标题
  if (structureLevel !== "full") return basename(absPath);
  const first = roots[0];
  if (!first) return basename(absPath);
  const text = stripHeadingHashes(first.title).trim();
  return text.length > 0 ? text : basename(absPath);
}

/**
 * 业务失败响应包装：失败原因落 `error`，`structureLevel` 按文档实况填——
 * 已读到文档的失败（查无、游标作废、start_from_line 出界）传该文档的真实档位；
 * 没读到文件的失败（闸门拒读、解析失败、路径解析失败）传 `none`（默认）。
 */
export function businessFailure(
  tool: ToolName,
  reason: string,
  hints: string[],
  sink: MetricsSink,
  opts: { docVersion?: string; structureLevel?: StructureLevel; structureLevelReason?: string } = {},
): Envelope {
  return makeEnvelope(
    {
      tool,
      docVersion: opts.docVersion,
      structureLevel: opts.structureLevel ?? "none",
      structureLevelReason: opts.structureLevelReason,
      error: reason,
      payload: null,
      nextActionsHint: hints,
    },
    sink,
  );
}

/** 旁路追加单条 notice（去重，无则原样返回），供单一出口附加 cwd 锚定或未比对版本声明 */
export function withNotice(envelope: Envelope, notice: string | undefined): Envelope {
  if (!notice || envelope.notices?.includes(notice)) return envelope;
  return { ...envelope, notices: [...(envelope.notices ?? []), notice] };
}

/** 读取失败的共用文案（stat 后读、缓存未命中读两处共用） */
const readFailureReason = (shown: string): string =>
  `Failed to read file: ${shown}. Retry unchanged later; if it keeps failing, check file permissions or whether another process is locking it`;

/** 坐标查无失败响应：给可抄的重试路径；已读到文档时由调用方传入真实 structureLevel */
export function unresolvedFailure(
  tool: "smart_read_section" | "smart_read_search",
  reason: string,
  sink: MetricsSink,
  opts: {
    requested?: string;
    docVersion?: string;
    path?: string;
    structureLevel?: StructureLevel;
    /** 已读到文档且档位非 full 时透传档位成因，与 error 区分 */
    structureLevelReason?: string;
  } = {},
): Envelope {
  const hintPath = opts.path ?? "<markdown_file_path>";
  const hints = [
    outlineHint(hintPath),
    tool === "smart_read_search" ? searchHint(hintPath) : sectionRetryHint(hintPath, opts.docVersion),
  ];
  return makeEnvelope(
    {
      tool,
      docVersion: opts.docVersion,
      structureLevel: opts.structureLevel ?? "none",
      structureLevelReason: opts.structureLevelReason,
      error: reason,
      // requested 回声调用方入参，必须截断并带可见标记，避免超长 heading 撑爆失败响应
      payload: { requested: opts.requested === undefined ? undefined : echoTitle(opts.requested) },
      nextActionsHint: hints,
    },
    sink,
  );
}

type Loaded =
  | { ok: true; docVersion: string; parsed: ParsedDoc; cacheHit: boolean; parseMs: number }
  | { ok: false; envelope: Envelope };

/** 读取失败的共用装载结果 */
const readFailure = (tool: ToolName, absPath: string, rt: Runtime): Loaded => ({
  ok: false,
  envelope: businessFailure(tool, readFailureReason(displayPath(absPath)), [outlineHint(absPath)], rt.metricsSink),
});

/** 大小超限的共用装载结果（stat 预检与 readFile 复检同源） */
const sizeLimitFailure = (tool: ToolName, absPath: string, size: number | bigint, rt: Runtime): Loaded => ({
  ok: false,
  envelope: businessFailure(
    tool,
    `File size ${size} bytes exceeds the ${rt.policy.maxFileSizeBytes}-byte limit: ${displayPath(absPath)}. Read was denied before loading it into memory; split the file, or raise maxFileSizeBytes in ${displayPath(rt.policy.configPath)}`,
    [outlineHint("<smaller_markdown_file_path>")],
    rt.metricsSink,
  ),
});

/** 读文件并复检实际字节数，防止 stat→readFile 间文件增大或虚拟文件绕过 maxFileSizeBytes */
async function readBoundedFile(
  tool: ToolName,
  absPath: string,
  rt: Runtime,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; failure: Loaded }> {
  let bytes: Buffer;
  try {
    bytes = await readFile(absPath);
  } catch {
    return { ok: false, failure: readFailure(tool, absPath, rt) };
  }
  if (bytes.length > rt.policy.maxFileSizeBytes) {
    return { ok: false, failure: sizeLimitFailure(tool, absPath, bytes.length, rt) };
  }
  return { ok: true, bytes };
}

/**
 * 字节 → 文本：BOM 嗅探先于二进制检测。有文本 BOM（UTF-8/UTF-16）时跳过 looksBinary 直接按 BOM
 * 解码（避免 UTF-16 中的 NUL 字节被误判为二进制）；无 BOM 时走 detect 的魔数/NUL 闸，再按
 * 严格 UTF-8 → 默认 GB18030 → 可选探测链解码。
 */
function decodeLoadedBytes(
  bytes: Buffer,
  absPath: string,
  rt: Runtime,
): { ok: true; text: string; encoding: string; notice?: string } | { ok: false; reason: string } {
  if (!sniffBom(bytes)) {
    const sniffed = detect(absPath, bytes);
    if (!sniffed.ok) return { ok: false, reason: sniffed.reason };
  }
  const decoded = decodeBytes(bytes, {
    detector: rt.encodingDetector,
    choice: rt.policy.convenience.encodingDetector,
  });
  if (!decoded.ok) return { ok: false, reason: `${decoded.reason}: ${displayPath(absPath)}` };
  return { ok: true, text: decoded.text, encoding: decoded.encoding, notice: decoded.notice };
}

const roundMs = (ms: number): number => Math.round(ms * 100) / 100;

interface BuildParsedDocInput {
  absPath: string;
  docKey: string;
  docVersion: string;
  mtimeMs: number;
  sizeBytes: number;
  source: string;
  scoreEnabled: boolean;
  encoding: string;
  encodingNotice?: string;
}

/**
 * 解析单份文档并构建进程级共享的基础产物（语法树、章节索引与属主行骨架）。
 * 检索词表（bigram）与词级词频/大纲呈现（ICU + tags + outline）留待对应工具按需惰性填充并挂回本条目。
 */
function buildParsedDoc(input: BuildParsedDocInput): { doc: ParsedDoc; parseMs: number } {
  const { absPath, docKey, docVersion, mtimeMs, sizeBytes, source, scoreEnabled, encoding, encodingNotice } = input;
  const t0 = performance.now();
  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const totalBytes = Buffer.byteLength(source, "utf8");
  const indexed = indexSections(parse);
  const structureLevel = empty ? "none" : indexed.structureLevel;
  // 结构质量评分关闭时不计算也不占缓存
  const score = empty || !scoreEnabled ? undefined : scoreStructure(parse, totalBytes);
  const lineStarts = buildLineStarts(source);
  const search = buildSearchIndex(indexed.roots, source, lineStarts, {
    codeSpans: parse.codeSpans,
    strongSpans: parse.strongSpans,
    urlSpans: parse.urlSpans,
    lazy: true,
  });
  search.frontmatterRange = parse.frontmatterRange;
  const doc: ParsedDoc = {
    docVersion,
    absPath,
    docKey,
    mtimeMs,
    sizeBytes,
    title: deriveTitle(indexed.roots, absPath, structureLevel),
    structureLevel,
    structureLevelReason: empty ? "Empty file; no readable content" : indexed.structureLevelReason,
    source,
    totalBytes,
    charCount: parse.charCount,
    lineCount: lineStarts.length,
    roots: indexed.roots,
    index: indexed.index,
    paragraphSpans: parse.paragraphs,
    lineStarts,
    score,
    frontmatter: parse.frontmatter,
    frontmatterRaw: parse.frontmatterRaw,
    // 内部字段（不进 payload）：search 命中渲染判 [frontmatter] 归属用
    frontmatterRange: parse.frontmatterRange,
    // 实际解码编码（小写规范化），供 outline file_meta.encoding 使用
    encoding: encoding.toLowerCase(),
    // 非 UTF-8 解码公告在同字节同编码下稳定，随解析产物缓存供三工具共用
    encodingNotice,
    search,
    weightBytes: parsedWeight(source.length, indexed.index.size, {
      termEntries: 0,
      lines: search.lineOwner.size,
      vocabSize: 0,
    }),
    lastAccess: Date.now(),
  };
  return { doc, parseMs: roundMs(performance.now() - t0) };
}

/** 按需填充检索侧 bigram/单字词表并同步累加缓存字节预算；返回本次增量耗时（毫秒） */
export function ensureDocSearchTerms(p: ParsedDoc, rt: Runtime): number {
  if (p.search.searchTermsReady !== false) return 0;
  const t0 = performance.now();
  ensureSearchTerms(p.search);
  const termEntries = p.search.docs.reduce((sum, d) => sum + d.tf.size, 0);
  rt.parseCache.grow(p, parsedWeight(0, 0, { termEntries, lines: 0, vocabSize: p.search.vocab.size }));
  return roundMs(performance.now() - t0);
}

/** 按需填充词级词频表（`wordTf` / `wordDocFreq`）并同步累加缓存字节预算；返回本次增量耗时（毫秒） */
export function ensureDocWordTerms(p: ParsedDoc, rt: Runtime): number {
  if (p.search.wordTermsReady !== false) return 0;
  const t0 = performance.now();
  ensureWordTerms(p.search, rt.tagTokenizer);
  const termEntries = p.search.docs.reduce((sum, d) => sum + d.wordTf.size, 0);
  rt.parseCache.grow(p, parsedWeight(0, 0, { termEntries, lines: 0, vocabSize: 0 }));
  return roundMs(performance.now() - t0);
}

/** 按需构建大纲 `[tags]` 与折叠呈现序列并挂回缓存条目；已存在时 O(1) 直接复用 */
export function ensureDocOutline(p: ParsedDoc, rt: Runtime): { outline: RenderedOutline; addedMs: number } {
  if (p.outline !== undefined) return { outline: p.outline, addedMs: 0 };
  const t0 = performance.now();
  ensureDocWordTerms(p, rt);
  const tags = buildAllTags(
    p.search,
    { maxTags: CONFIG.searchTagsMax, maxChars: CONFIG.searchTagChars },
    rt.tagTokenizer,
  );
  p.outline = renderOutline(
    p.roots,
    p.totalBytes,
    {
      degraded: p.structureLevel === "paragraphs",
      firstLineInToc: rt.policy.convenience.outlineFirstLineEnabled,
      firstLineChars: rt.policy.convenience.outlineFirstLineChars,
    },
    tags,
  );
  return { outline: p.outline, addedMs: roundMs(performance.now() - t0) };
}

export interface LoadedDocContext {
  docVersion: string;
  parsed: ParsedDoc;
  cacheHit: boolean;
  parseMs: number;
  anchorNotice?: string;
}

export interface LoadDocRequest {
  args: { path: string };
  rt: Runtime;
  anchor: PathAnchor;
  tool: ToolName;
}

/**
 * 三工具共用的文档加载与单一出口管道：先回收过期缓存、锚定输入路径（相对路径优先锚到
 * 客户端 roots，未支持时退回服务端 cwd 并附加 notice），再经白名单与缓存加载文档。
 * 强制所有加载后的成功与失败出口一律附加 anchorNotice，杜绝早退分支漏传。
 */
export async function withLoadedDoc(req: LoadDocRequest, run: (ctx: LoadedDocContext) => Envelope): Promise<Envelope> {
  req.rt.sweep();
  const resolved = await req.anchor.resolvePath(req.args.path);
  if (!resolved.ok) {
    return businessFailure(req.tool, resolved.reason, [outlineHint("<absolute_path>")], req.rt.metricsSink);
  }
  const loaded = await loadDocByPath(req.rt, resolved.absPath, req.tool);
  if (!loaded.ok) return withNotice(loaded.envelope, resolved.notice);
  return withNotice(
    run({
      docVersion: loaded.docVersion,
      parsed: loaded.parsed,
      cacheHit: loaded.cacheHit,
      parseMs: loaded.parseMs,
      anchorNotice: resolved.notice,
    }),
    resolved.notice,
  );
}

/**
 * 装载文档：`stat` 定版本 → 进程级解析缓存。
 * 细粒度 mtime 的文档命中缓存时不读文件内容；恰整秒 mtime（精度不可信）按内容哈希算版本戳。
 * 文件被改则键变，旧版本条目在写入缓存时清退并计入 rebuild。
 */
async function loadDocByPath(
  rt: Runtime,
  rawPath: string,
  tool: "smart_read_outline" | "smart_read_section" | "smart_read_search",
): Promise<Loaded> {
  const absPath = resolve(rawPath);
  // 白名单先于任何磁盘动作：越界路径不探测存在性
  const denied = rt.policy.checkPath(absPath);
  if (denied) {
    return {
      ok: false,
      envelope: businessFailure(tool, denied, [outlineHint("<markdown_file_path>")], rt.metricsSink),
    };
  }
  // 扩展名闸门在 stat 之前：非 Markdown 不触碰文件系统
  const byName = detect(absPath);
  if (!byName.ok) {
    return {
      ok: false,
      envelope: businessFailure(tool, byName.reason, [outlineHint("<markdown_file_path>")], rt.metricsSink),
    };
  }
  let statResult;
  try {
    // BigInt 模式取 mtimeNs，用于判断时间戳是否恰整秒
    statResult = await stat(absPath, { bigint: true });
  } catch {
    return {
      ok: false,
      envelope: businessFailure(
        tool,
        `File not found or inaccessible: ${displayPath(absPath)}. Check path spelling, including case and separators; for a relative path, retry with an absolute path`,
        [outlineHint(absPath)],
        rt.metricsSink,
      ),
    };
  }
  // 拒绝目录、管道与特殊设备，避免 readFile 报 EISDIR 或阻塞
  if (!statResult.isFile()) {
    return {
      ok: false,
      envelope: businessFailure(
        tool,
        `Failed to read file: path is not a regular file (directory, pipe, or special file cannot be read): ${displayPath(absPath)}`,
        [outlineHint("<markdown_file_path>")],
        rt.metricsSink,
      ),
    };
  }
  // 大小上限预检：按 stat 字节数拒绝超限文件，避免读入内存
  if (statResult.size > BigInt(rt.policy.maxFileSizeBytes)) {
    return sizeLimitFailure(tool, absPath, statResult.size, rt);
  }

  // 物理身份键：优先取 stat 的 dev+ino（零增量系统调用），ino 不可用时退化回规范化路径键
  const docKey = identityFromStat(absPath, statResult);
  // 分层版本材料：mtime 恰整秒（粗粒度文件系统精度不可信）时升级为全文内容哈希；
  // 带亚秒小数时用 mtimeNs+size，缓存命中时可免读磁盘（已知权衡：还原时间戳且同尺寸的改写会撞键）
  let material: string;
  let bytes: Buffer | undefined;
  if (statResult.mtimeNs % 1_000_000_000n === 0n) {
    const read = await readBoundedFile(tool, absPath, rt);
    if (!read.ok) return read.failure;
    bytes = read.bytes;
    material = `content:${createHash("sha256").update(bytes).digest("hex")}`;
  } else {
    material = `mtime:${statResult.mtimeNs}\n${statResult.size}`;
  }
  const docVersion = makeDocVersion(docKey, material);
  const cacheKey = parseCacheKey(docKey, material);
  let parsed: ParsedDoc;
  let cacheHit: boolean;
  let parseMs = 0;
  const cached = rt.parseCache.get(cacheKey);
  if (cached) {
    rt.parseCache.recordHit();
    parsed = cached;
    cacheHit = true;
  } else {
    rt.parseCache.recordMiss();
    cacheHit = false;
    if (bytes === undefined) {
      const read = await readBoundedFile(tool, absPath, rt);
      if (!read.ok) return read.failure;
      bytes = read.bytes;
    }
    const decoded = decodeLoadedBytes(bytes, absPath, rt);
    if (!decoded.ok) {
      return {
        ok: false,
        envelope: businessFailure(tool, decoded.reason, [outlineHint("<markdown_file_path>")], rt.metricsSink),
      };
    }
    const built = buildParsedDoc({
      absPath,
      docKey,
      docVersion,
      mtimeMs: Number(statResult.mtimeMs),
      sizeBytes: Number(statResult.size),
      source: decoded.text,
      scoreEnabled: rt.policy.convenience.structureQualityEnabled,
      encoding: decoded.encoding,
      encodingNotice: decoded.notice,
    });
    parsed = built.doc;
    parseMs = built.parseMs;
    rt.parseCache.put(cacheKey, parsed);
  }

  return { ok: true, docVersion, parsed, cacheHit, parseMs };
}

/**
 * frontmatter 原文按 frontmatterRawCharLimit 截断：超限只切在换行边界（不给半条键值），
 * 返回本次可交付的原文与被切掉的字符数。
 */
function truncateFrontmatterRaw(full: string): { given: string; omitted: number } {
  const limit = CONFIG.frontmatterRawCharLimit;
  if (full.length <= limit) return { given: full, omitted: 0 };
  const cut = full.lastIndexOf("\n", limit);
  const given = full.slice(0, cut > 0 ? cut : limit);
  return { given, omitted: full.length - given.length };
}

/**
 * 文档头出口（与 file_meta、structure 平级）：含单行键值 fields、可选原文 raw、未交付字符数 raw_omitted_chars。
 * - includeRaw=false（默认）：省略 raw，raw_omitted_chars 报原文全长；
 * - includeRaw=true：返回受 frontmatterRawCharLimit 截断的 raw，raw_omitted_chars 报被切掉的字符数。
 * 无 frontmatter 时返回 undefined。
 */
export function frontmatterField(
  p: ParsedDoc,
  includeRaw: boolean,
): { fields: Record<string, unknown>; raw?: string; raw_omitted_chars: number } | undefined {
  const raw = p.frontmatterRaw;
  if (!p.frontmatter && !raw) return undefined;
  const full = raw ?? "";
  if (!includeRaw) return { fields: p.frontmatter ?? {}, raw_omitted_chars: full.length };
  const { given, omitted } = truncateFrontmatterRaw(full);
  return {
    fields: p.frontmatter ?? {},
    ...(given && given.trim().length > 0 ? { raw: given } : {}),
    raw_omitted_chars: omitted,
  };
}

/**
 * raw_omitted_chars > 0 时补一条补取指引：
 * - raw 未交付（默认 false）：提示可传 frontmatter_raw=true 取原文；
 * - raw 已交付但超上限被截断：改提示按行号读取文头零散行获取其余部分。
 */
export function pushFrontmatterHint(
  hints: string[],
  path: string,
  fm: ReturnType<typeof frontmatterField>,
  docVersion: string,
): void {
  if (fm === undefined || fm.raw_omitted_chars <= 0) return;
  hints.push(fm.raw !== undefined ? frontmatterTruncatedHint(path, docVersion) : frontmatterRawHint(path));
}
