/** 三个阅读工具共用的文档加载、解析缓存与失败响应编排。 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CONFIG } from "../config.js";
import { inheritDeliveryFacts } from "../deliveryDiagnostics.js";
import {
  finalizeDelivered,
  frontmatterBudgetOmittedHint,
  frontmatterRawHint,
  frontmatterTruncatedHint,
  inheritCandidateMeta,
  makeEnvelope,
  outlineHint,
  searchHint,
  sectionRetryHint,
  type DeliveredEnvelope,
} from "../envelope.js";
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
import { cpLength, takeChars } from "../util/text/codePoints.js";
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
  opts: { docVersion?: string; structureLevel?: StructureLevel; structureLevelReason?: string } = {},
): Envelope {
  return makeEnvelope({
    tool,
    docVersion: opts.docVersion,
    structureLevel: opts.structureLevel ?? "none",
    structureLevelReason: opts.structureLevelReason,
    error: reason,
    payload: null,
    nextActionsHint: hints,
  });
}

/** 旁路追加单条 notice（去重，无则原样返回），并继承交付事实与候选遥测元数据 */
function withNotice(envelope: Envelope, notice: string | undefined): Envelope {
  if (!notice || envelope.notices?.includes(notice)) return envelope;
  const next = { ...envelope, notices: [...(envelope.notices ?? []), notice] };
  inheritDeliveryFacts(envelope, next);
  inheritCandidateMeta(envelope, next);
  return next;
}

/** 出口统一收尾：锚定 notice 与哨兵 notice 各走各的槽，不能互相覆盖 */
export function finalizeEnvelope(
  envelope: Envelope,
  anchorNotice: string | undefined,
  versionNotice?: string,
): Envelope {
  return withNotice(withNotice(envelope, versionNotice), anchorNotice);
}

/** 读取失败的共用文案（stat 后读、缓存未命中读两处共用） */
const readFailureReason = (shown: string): string =>
  `Failed to read file: ${shown}. Retry unchanged later; if it keeps failing, check file permissions or whether another process is locking it`;

/** 坐标查无失败响应：给可抄的重试路径；已读到文档时由调用方传入真实 structureLevel */
export function unresolvedFailure(
  tool: "smart_read_section" | "smart_read_search",
  reason: string,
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
  return makeEnvelope({
    tool,
    docVersion: opts.docVersion,
    structureLevel: opts.structureLevel ?? "none",
    structureLevelReason: opts.structureLevelReason,
    error: reason,
    // requested 回声调用方入参，必须截断并带可见标记，避免超长 heading 撑爆失败响应
    payload: { requested: opts.requested === undefined ? undefined : echoTitle(opts.requested) },
    nextActionsHint: hints,
  });
}

type Loaded =
  | { ok: true; docVersion: string; parsed: ParsedDoc; cacheHit: boolean; parseMs: number }
  | { ok: false; envelope: Envelope };

/** 读取失败的共用装载结果 */
const readFailure = (tool: ToolName, absPath: string): Loaded => ({
  ok: false,
  envelope: businessFailure(tool, readFailureReason(displayPath(absPath)), [outlineHint(absPath)]),
});

/** 大小超限的共用装载结果（stat 预检与 readFile 复检同源） */
const sizeLimitFailure = (tool: ToolName, absPath: string, size: number | bigint, rt: Runtime): Loaded => ({
  ok: false,
  envelope: businessFailure(
    tool,
    `File size ${size} bytes exceeds the ${rt.policy.maxFileSizeBytes}-byte limit: ${displayPath(absPath)}. Read was denied before loading it into memory; split the file, or raise maxFileSizeBytes in ${displayPath(rt.policy.configPath)}`,
    [outlineHint("<smaller_markdown_file_path>")],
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
    return { ok: false, failure: readFailure(tool, absPath) };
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
  /** 该工具的整响应硬帽（字节，最终 JSON.stringify 口径） */
  maxBytes: number;
}

/** handler 可返回裸候选，或附带按工具语义重建的降级闭包；二者都必须经最终硬闸才交付 */
export type ToolRunResult = Envelope | { envelope: Envelope; rebuild?: () => Envelope };

/**
 * 三工具共用的文档加载与单一出口管道：先回收过期缓存、锚定输入路径，再经白名单与缓存加载文档。
 * 强制所有出口在追加全部公共公告后经过 finalizeDelivered 整响应硬闸并冻结为 DeliveredEnvelope。
 */
export async function withLoadedDoc(
  req: LoadDocRequest,
  run: (ctx: LoadedDocContext) => ToolRunResult,
): Promise<DeliveredEnvelope> {
  req.rt.sweep();
  const resolved = await req.anchor.resolvePath(req.args.path);
  if (!resolved.ok) {
    return finalizeDelivered(businessFailure(req.tool, resolved.reason, [outlineHint("<absolute_path>")]), {
      maxBytes: req.maxBytes,
      sink: req.rt.metricsSink,
    });
  }
  const loaded = await loadDocByPath(req.rt, resolved.absPath, req.tool);
  if (!loaded.ok) {
    return finalizeDelivered(loaded.envelope, {
      maxBytes: req.maxBytes,
      extraNotices: [resolved.notice],
      sink: req.rt.metricsSink,
    });
  }
  const result = run({
    docVersion: loaded.docVersion,
    parsed: loaded.parsed,
    cacheHit: loaded.cacheHit,
    parseMs: loaded.parseMs,
    anchorNotice: resolved.notice,
  });
  const candidate = "envelope" in result ? result.envelope : result;
  return finalizeDelivered(candidate, {
    maxBytes: req.maxBytes,
    extraNotices: [resolved.notice],
    rebuild: "envelope" in result ? result.rebuild : undefined,
    sink: req.rt.metricsSink,
  });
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
      envelope: businessFailure(tool, denied, [outlineHint("<markdown_file_path>")]),
    };
  }
  // 扩展名闸门在 stat 之前：非 Markdown 不触碰文件系统
  const byName = detect(absPath);
  if (!byName.ok) {
    return {
      ok: false,
      envelope: businessFailure(tool, byName.reason, [outlineHint("<markdown_file_path>")]),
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
        envelope: businessFailure(tool, decoded.reason, [outlineHint("<markdown_file_path>")]),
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
 * frontmatter 原文按 frontmatterRawCharLimit 截断：超限优先切在换行边界；
 * 无换行硬切时若末码元落到高代理则退 1 码元，避免切裂 UTF-16 代理对。
 */
function truncateFrontmatterRaw(full: string): { given: string; omitted: number } {
  const limit = CONFIG.frontmatterRawCharLimit;
  if (full.length <= limit) return { given: full, omitted: 0 };
  const cut = full.lastIndexOf("\n", limit);
  let end = cut > 0 ? cut : limit;
  if (cut <= 0 && end > 0) {
    const lastUnit = full.charCodeAt(end - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;
  }
  const given = full.slice(0, end);
  return { given, omitted: full.length - given.length };
}

interface FrontmatterPayload {
  fields: Record<string, string>;
  raw?: string;
  raw_omitted_chars: number;
  fields_omitted_chars?: number;
  fields_omitted_count?: number;
}

interface FrontmatterFieldBuild {
  payload: FrontmatterPayload;
  truncatedFields: number;
  omittedChars: number;
  omittedKeyFields: number;
  omittedBudgetFields: number;
}

/** 裁剪 frontmatter 标量字段：单值按码点封顶并标注省略量，超长键名与超总字节帽尾部键分别归因。 */
function boundFrontmatterFields(source: Record<string, string>): {
  fields: Record<string, string>;
  truncatedFields: number;
  omittedChars: number;
  omittedKeyFields: number;
  omittedBudgetFields: number;
} {
  const fields: Record<string, string> = {};
  let truncatedFields = 0;
  let omittedChars = 0;
  let omittedKeyFields = 0;
  let omittedBudgetFields = 0;
  const maxKey = CONFIG.frontmatterFieldKeyMaxChars;
  const maxVal = CONFIG.frontmatterFieldValueMaxChars;
  const maxBytes = CONFIG.frontmatterFieldsMaxBytes;

  for (const [key, rawValue] of Object.entries(source)) {
    if (cpLength(key) > maxKey) {
      omittedKeyFields++;
      continue;
    }
    const valLen = cpLength(rawValue);
    const clipped = valLen > maxVal;
    const omitted = clipped ? valLen - maxVal : 0;
    const value = clipped ? `${takeChars(rawValue, maxVal)}...(omitted ${omitted} code points)` : rawValue;
    const candidate = { ...fields, [key]: value };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > maxBytes) {
      omittedBudgetFields++;
      continue;
    }
    fields[key] = value;
    if (clipped) {
      truncatedFields++;
      omittedChars += omitted;
    }
  }
  return { fields, truncatedFields, omittedChars, omittedKeyFields, omittedBudgetFields };
}

/** 文档头出口：标量 fields 恒返回且受码点/字节帽保护；raw 按需返回。无 frontmatter 返回 undefined。 */
export function frontmatterField(p: ParsedDoc, includeRaw: boolean): FrontmatterFieldBuild | undefined {
  const raw = p.frontmatterRaw;
  if (!p.frontmatter && !raw) return undefined;
  const full = raw ?? "";
  const bounded = boundFrontmatterFields(p.frontmatter ?? {});
  const omittedFields = bounded.omittedKeyFields + bounded.omittedBudgetFields;
  const extraStats = {
    ...(bounded.omittedChars > 0 ? { fields_omitted_chars: bounded.omittedChars } : {}),
    ...(omittedFields > 0 ? { fields_omitted_count: omittedFields } : {}),
  };
  if (!includeRaw) {
    return {
      payload: { fields: bounded.fields, raw_omitted_chars: full.length, ...extraStats },
      truncatedFields: bounded.truncatedFields,
      omittedChars: bounded.omittedChars,
      omittedKeyFields: bounded.omittedKeyFields,
      omittedBudgetFields: bounded.omittedBudgetFields,
    };
  }
  const { given, omitted } = truncateFrontmatterRaw(full);
  return {
    payload: {
      fields: bounded.fields,
      ...(given && given.trim().length > 0 ? { raw: given } : {}),
      raw_omitted_chars: omitted,
      ...extraStats,
    },
    truncatedFields: bounded.truncatedFields,
    omittedChars: bounded.omittedChars,
    omittedKeyFields: bounded.omittedKeyFields,
    omittedBudgetFields: bounded.omittedBudgetFields,
  };
}

/**
 * raw_omitted_chars > 0 时按三态补取指引：
 * - raw 未请求：提示传 frontmatter_raw=true；
 * - raw 已请求但因整响应预算兜底被省略：改指按行号直读文头（不发空操作）；
 * - raw 已交付但超 4000 上限被截断：改指按行号直读文头。
 */
export function pushFrontmatterHint(
  hints: string[],
  opts: {
    path: string;
    fm: FrontmatterPayload | undefined;
    docVersion: string;
    rawOmittedByBudget?: boolean;
  },
): void {
  const { path, fm, docVersion, rawOmittedByBudget = false } = opts;
  if (fm === undefined || fm.raw_omitted_chars <= 0) return;
  if (fm.raw !== undefined) {
    hints.push(frontmatterTruncatedHint(path, docVersion));
    return;
  }
  hints.push(rawOmittedByBudget ? frontmatterBudgetOmittedHint(path, docVersion) : frontmatterRawHint(path));
}
