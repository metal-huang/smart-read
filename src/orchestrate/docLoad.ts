/**
 * 三个阅读工具共用的文档加载、解析缓存与失败响应编排（src 分层批 5b，2026-11-29）。
 * 从 router.ts 纯机械搬出，函数体与对外 wire 行为不变；三工具编排已随批 5c 迁入同目录 outline/section/search.ts。
 * displayPath 直接依赖 util/path 底层，不经过 envelope 转发。
 */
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
import { buildSearchIndex } from "../search/searchIndex.js";
import { buildAllTags } from "../search/outlineTags.js";
import { makeDocVersion, parseCacheKey, parsedWeight } from "../session/parseCache.js";
import { displayPath } from "../util/path/displayPath.js";
import { stripHeadingHashes } from "../util/text/stripHeadingHashes.js";
import type { Envelope, IndexedNode, ParsedDoc, StructureLevel, ToolName } from "../types.js";

/** 主题线索：首个根标题纯文本（剥 "# " 前缀），无标题时用文件名——降级也不丢"这是在讲什么" */
function deriveTitle(roots: IndexedNode[], absPath: string, structureLevel: StructureLevel): string {
  // 降级/纯文本的"根标题"是我们生成的段落组标签（「（段落组 1）」），拿它当文档名等于冒充（裁定 19）
  if (structureLevel !== "full") return basename(absPath);
  const first = roots[0];
  if (!first) return basename(absPath);
  const text = stripHeadingHashes(first.title).trim();
  return text.length > 0 ? text : basename(absPath);
}

/**
 * 业务失败响应包装（2026-10-06 裁定 32）：失败原因落`error`，档位**照实填**。
 * `structureLevel` 由调用点按 DESIGN §3 分类表给：
 * - 已读到文档的失败（查无、游标作废、start_from_line 出界）⇒ 传该文档的真实档位；
 * - 没读到文件的失败（闸门拒读、解析失败、路径解析失败）⇒ 传 `none`（默认），那是真话。
 * 旧口径在此硬填 `plain_text`，让"坐标没对上"被读成"这份文档没结构"（裁定 32 §1.2）。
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

/** 出口统一收尾：裁定 29 的锚定 notice（cwd 回退声明）是响应包装组装后的旁路追加 */
function withNotice(envelope: Envelope, notice: string | undefined): Envelope {
  if (!notice || envelope.notices?.includes(notice)) return envelope;
  return { ...envelope, notices: [...(envelope.notices ?? []), notice] };
}

/** 读取失败的共用文案（E2-② 2026-10-09 补指引）：两处调用点（stat 后读、缓存重读）同因同果 */
const readFailureReason = (shown: string): string =>
  `Failed to read file: ${shown}. Retry unchanged later; if it keeps failing, check file permissions or whether another process is locking it`;

/**
 * §3.1.5 规则 3（裁定 28 后只剩"坐标查无"一支；裁定 31 无状态化后不再回带文档清单）：给可抄的重试路径。
 * 裁定 32：坐标查无时文档已解析在手（往往结构完好），故 `structureLevel` 由调用点传真实档位。
 */
export function unresolvedFailure(
  tool: "smart_read_section" | "smart_read_search",
  reason: string,
  sink: MetricsSink,
  opts: {
    requested?: string;
    docVersion?: string;
    path?: string;
    structureLevel?: StructureLevel;
    /** 档位成因（裁定 32 §2.2 合成规则 2）：已读到文档且档位非 full 的失败响应照常带它，解释档位、区别于 error */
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
      // requested 回声调用方入参（heading 原文）：2026-10-09 台账 P1-11 同类闸——入参长度不受文件上限约束，
      // 一条超长 heading 查无就能让失败响应包装裸奔。截断带同族可见标记（与 search query 的码位上限同族思路）
      payload: { requested: opts.requested === undefined ? undefined : echoTitle(opts.requested) },
      nextActionsHint: hints,
    },
    sink,
  );
}

type Loaded =
  | { ok: true; docVersion: string; parsed: ParsedDoc; cacheHit: boolean; parseMs: number }
  | { ok: false; envelope: Envelope };

/**
 * 读取失败的共用装载结果（stat 后读 / 缓存重读两处调用点同构——E2-② 把文案收进 readFailureReason 后，
 * 两个调用点剩下的响应包装构造逐字相同，被 jscpd 判成 14 行克隆块、2026-10-09 门禁拦下；构造也收进来）
 */
const readFailure = (tool: ToolName, absPath: string, rt: Runtime): Loaded => ({
  ok: false,
  envelope: businessFailure(tool, readFailureReason(displayPath(absPath)), [outlineHint(absPath)], rt.metricsSink),
});

/**
 * 字节 → 文本（DESIGN 20261116 非UTF8编码处理 §六）：BOM 嗅探必须先于 looksBinary。有文本 BOM
 * （UTF-8/UTF-16）⇒ 跳过 looksBinary 直接按 BOM 编码解码（UTF-16 含 NUL 会被 NUL 密度闸误判二进制）；
 * 无 BOM ⇒ 仍走现有 detect 的魔数/NUL 闸（阈值不改），再严格 UTF-8 → 默认 GB18030 → 可选探测。
 * 失败只回原因（路径在此补齐）；成功回文本与可选的非 UTF-8 notice。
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
  // decoded.encoding 透传给 ParsedDoc：outline 的 file_meta.encoding 用它（DESIGN 20261118），不新增解码逻辑
  return { ok: true, text: decoded.text, encoding: decoded.encoding, notice: decoded.notice };
}

/** 解析一份文档 → 进程级共享的解析产物（设计 §3.2-2：全文 BPE 只在这里付一次） */
function buildParsedDoc(
  absPath: string,
  docKey: string,
  docVersion: string,
  mtimeMs: number,
  sizeBytes: number,
  source: string,
  firstLineInToc: boolean,
  firstLineChars: number,
  tagTokenizer: Runtime["tagTokenizer"],
  scoreEnabled: boolean,
  encoding: string,
  encodingNotice?: string,
): { doc: ParsedDoc; parseMs: number } {
  const t0 = performance.now();
  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const totalBytes = Buffer.byteLength(source, "utf8");
  const indexed = indexSections(parse);
  const structureLevel = empty ? "none" : indexed.structureLevel;
  // 实验性结构质量评分（2026-10-16 默认关）：关时不计算也不进缓存——分数既不出网也不占字节账
  const score = empty || !scoreEnabled ? undefined : scoreStructure(parse, totalBytes);
  const lineStarts = buildLineStarts(source);
  // 批 B：search 索引与大纲 tags 同源同建（裁定 4"一次建好两边用"），随解析产物进缓存。
  // tags 候选源是按词切的 wordTf（DESIGN 20261009 裁定 T1），建索引时多跑一遍词切。
  // 2026-11-22 代码区间一并传入：tags 的「代码块词」那道按它算占比（DESIGN 20261122 §四）
  const search = buildSearchIndex(indexed.roots, source, lineStarts, {
    tokenizer: tagTokenizer,
    codeSpans: parse.codeSpans,
    strongSpans: parse.strongSpans,
    urlSpans: parse.urlSpans,
  });
  // DESIGN 20261118：frontmatterRange 透传给 search 索引，供语法模式的 tag 行判定与结构奖励
  search.frontmatterRange = parse.frontmatterRange;
  const tags = buildAllTags(search, { maxTags: CONFIG.searchTagsMax, maxChars: CONFIG.searchTagChars }, tagTokenizer);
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
    // DESIGN 20261121：码点数（parse 期已算，随缓存）与总行数（行表长度，与行号坐标一致）
    charCount: parse.charCount,
    lineCount: lineStarts.length,
    roots: indexed.roots,
    index: indexed.index,
    paragraphSpans: parse.paragraphs,
    lineStarts,
    score,
    frontmatter: parse.frontmatter,
    frontmatterRaw: parse.frontmatterRaw,
    // 内部字段（不进 payload）：search 命中渲染判 [frontmatter] 归属用（DESIGN 20261116 §五）
    frontmatterRange: parse.frontmatterRange,
    // 解码实际采用的编码，小写规范化（DESIGN 20261118）：outline 的 file_meta.encoding 用它，随解析缓存保存
    encoding: encoding.toLowerCase(),
    // 非 UTF-8 解码公告随文档缓存：同字节同编码下稳定，三条响应共用（DESIGN 20261116 §七）
    encodingNotice,
    // 折叠后的呈现序列随文档版本缓存：翻页请求因此只付窗口成本（设计 §4.2-6）
    // 呈现序列随文档缓存：开关与首行长度（裁定 21）取的是 Runtime 构造时读定的 config，
    // 而解析缓存也按 Runtime 实例持有，故缓存不会跨配置串味（2026-10-06 缺陷 1 修复：
    // 建缓存这一支此前根本没有长度形参，compact 满配成本静默按默认 40 算）
    outline: renderOutline(
      indexed.roots,
      score,
      totalBytes,
      {
        degraded: structureLevel === "paragraphs",
        firstLineInToc,
        firstLineChars,
      },
      tags,
    ),
    search,
    weightBytes: parsedWeight(source.length, indexed.index.size, {
      // wordTf 与 bigram tf 并存于缓存条目，字节记账把两份词表都算进去（DESIGN 20261009 裁定 T1）
      termEntries: search.docs.reduce((sum, d) => sum + d.tf.size + d.wordTf.size, 0),
      lines: search.lineOwner.size,
      vocabSize: search.vocab.size,
    }),
    lastAccess: Date.now(),
  };
  return { doc, parseMs: Math.round((performance.now() - t0) * 100) / 100 };
}

/**
 * 裁定 29（2026-10-01）入口锚定：相对路径优先锚到客户端 roots 声明的项目根——唯一命中直读；
 * 多根命中 / 零命中在这里就回 in-band 失败响应包装；客户端不支持 roots 时退回服务端 cwd 解析，
 * 由调用方把 notice 旁路追加进响应 notices。绝对路径照旧，不查 roots。
 * roots 只是便利锚点：白名单 checkPath 照旧在 loadDocByPath 里作用于解析后的最终路径，两者不合并。
 */
async function resolveInputPath(
  anchor: PathAnchor,
  rawPath: string,
  tool: ToolName,
  sink: MetricsSink,
): Promise<{ absPath: string; notice?: string; envelope?: never } | { envelope: Envelope; absPath?: never }> {
  const resolved = await anchor.resolvePath(rawPath);
  if (!resolved.ok) {
    return { envelope: businessFailure(tool, resolved.reason, [outlineHint("<absolute_path>")], sink) };
  }
  return { absPath: resolved.absPath, notice: resolved.notice };
}

/** 三 handler 共用的开场（模块私有，经 withLoadedDoc 统一调度）：缓存清扫 → 锚定（裁定 29） */
async function openTarget(
  args: { path: string },
  rt: Runtime,
  anchor: PathAnchor,
  tool: ToolName,
): Promise<{ ok: true; absPath: string; notice?: string } | { ok: false; envelope: Envelope }> {
  rt.sweep();
  const target = await resolveInputPath(anchor, args.path, tool, rt.metricsSink);
  if (target.envelope) return { ok: false, envelope: target.envelope };
  return { ok: true, absPath: target.absPath, notice: target.notice };
}

/** 出口统一收尾：锚定 notice（裁定 29 的 cwd 回退声明）与哨兵 notice 各走各的槽，不能互相覆盖。 */
function finalizeEnvelope(envelope: Envelope, anchorNotice: string | undefined, versionNotice?: string): Envelope {
  return withNotice(withNotice(envelope, versionNotice), anchorNotice);
}
export { finalizeEnvelope };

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
 * 三工具共用的文档加载与单一出口管道：隐藏 openTarget / loadDocByPath，强制文档加载后的
 * 所有成功与失败出口一律经过 finalizeEnvelope 附加 anchorNotice，杜绝早退分支漏传 notice。
 */
export async function withLoadedDoc(req: LoadDocRequest, run: (ctx: LoadedDocContext) => Envelope): Promise<Envelope> {
  const opened = await openTarget(req.args, req.rt, req.anchor, req.tool);
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(req.rt, opened.absPath, req.tool);
  if (!loaded.ok) return finalizeEnvelope(loaded.envelope, opened.notice);
  return finalizeEnvelope(
    run({
      docVersion: loaded.docVersion,
      parsed: loaded.parsed,
      cacheHit: loaded.cacheHit,
      parseMs: loaded.parseMs,
      anchorNotice: opened.notice,
    }),
    opened.notice,
  );
}

/**
 * 装载文档（模块私有，经 withLoadedDoc 调度；PRD §4.2 + 裁定 2）：`stat` 定版本 → 进程级解析缓存。
 * 细粒度 mtime 的文档命中缓存时**连文件都不读**；恰整秒 mtime（精度不可信）的文档按分层戳
 * 每次读全文算内容哈希（裁定 30）。文件被改则键变，旧版本条目由缓存写入时清退（记一次 rebuild）。
 */
async function loadDocByPath(
  rt: Runtime,
  rawPath: string,
  tool: "smart_read_outline" | "smart_read_section" | "smart_read_search",
): Promise<Loaded> {
  const absPath = resolve(rawPath);
  // G3 白名单先于任何磁盘动作：越界路径连"存在与否"都不去探测
  const denied = rt.policy.checkPath(absPath);
  if (denied) {
    return {
      ok: false,
      envelope: businessFailure(tool, denied, [outlineHint("<markdown_file_path>")], rt.metricsSink),
    };
  }
  // G1 扩展名闸门同样在 stat 之前：非 Markdown 不必碰文件系统（.env / .py / .pdf 一律 Level 2）
  const byName = detect(absPath);
  if (!byName.ok) {
    return {
      ok: false,
      envelope: businessFailure(tool, byName.reason, [outlineHint("<markdown_file_path>")], rt.metricsSink),
    };
  }
  let statResult;
  try {
    // BigInt 模式取 mtimeNs：分层戳（2026-10-02 裁定 30）按"恰整秒 ⇒ 精度不可信"分流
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
  // G2 大小上限：用 stat 的字节数判定，超限**不读入内存**
  if (statResult.size > BigInt(rt.policy.maxFileSizeBytes)) {
    return {
      ok: false,
      envelope: businessFailure(
        tool,
        `File size ${statResult.size} bytes exceeds the ${rt.policy.maxFileSizeBytes}-byte limit: ${displayPath(absPath)}. Read was denied before loading it into memory; split the file, or raise maxFileSizeBytes in ${displayPath(rt.policy.configPath)}`,
        [outlineHint("<smaller_markdown_file_path>")],
        rt.metricsSink,
      ),
    };
  }

  // 2026-10-02 裁定：文档身份一律走规范化路径键（符号链接拆掉 + Windows 小写归一）——
  // 同一物理文件的变体拼法共享同一 doc_version、同一缓存条目、同一漂移比对基准。
  // 2026-10-06 复审修订（P0-1）：热路径改取 stat 的 dev+ino（零增量系统调用，见 pathIdentity），
  // realpath 形态降为 ino 报不出时的退化档
  const docKey = identityFromStat(absPath, statResult);
  // 分层戳（2026-10-02 裁定 30）：mtime 恰整秒 ⇒ 粗粒度文件系统（FAT32 两秒一跳、1 秒网络盘）
  // 存不出带小数的时间戳 ⇒ 精度不可信 ⇒ 版本材料升级为全文内容哈希——整秒误判方向不存在（能存小数的盘
  // 不会把写入时刻恰好压成整秒），代价是这类文件每次校验都要读全文+哈希（≤2MiB 几毫秒）；
  // 带亚秒小数 ⇒ 材料用 mtimeNs+size，缓存命中时连文件都不读（旧行为保留）。doc_version 对调用方
  // 是不透明串，两种材料形态共存无妨；解析缓存键用同一份材料。
  // 已知代价（2026-10-06 回改过度断言，台账 P2-1）：mtimeNs+size 材料下「时间戳还原 + 同尺寸」改写
  // （utimesSync 还原 mtime 之类）会撞键漏检、零信号——M2.5 设计 §7.2 已登记为接受的已知代价
  let material: string;
  let bytes: Buffer | undefined;
  if (statResult.mtimeNs % 1_000_000_000n === 0n) {
    try {
      bytes = await readFile(absPath);
    } catch {
      return readFailure(tool, absPath, rt);
    }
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
      try {
        bytes = await readFile(absPath);
      } catch {
        return readFailure(tool, absPath, rt);
      }
    }
    // 解码（DESIGN 20261116 §六）：BOM 嗅探先于 looksBinary——有文本 BOM 跳过魔数/NUL 闸，
    // 无 BOM 仍走现有 detect（魔数与 NUL 阈值不变）。BOM 剥离与严格 UTF-8/GB18030/探测都在 decodeLoadedBytes。
    const decoded = decodeLoadedBytes(bytes, absPath, rt);
    if (!decoded.ok) {
      return {
        ok: false,
        envelope: businessFailure(tool, decoded.reason, [outlineHint("<markdown_file_path>")], rt.metricsSink),
      };
    }
    const built = buildParsedDoc(
      absPath,
      docKey,
      docVersion,
      Number(statResult.mtimeMs),
      Number(statResult.size),
      decoded.text,
      rt.policy.convenience.outlineFirstLineEnabled,
      rt.policy.convenience.outlineFirstLineChars,
      rt.tagTokenizer,
      rt.policy.convenience.structureQualityEnabled,
      decoded.encoding,
      decoded.notice,
    );
    parsed = built.doc;
    parseMs = built.parseMs;
    rt.parseCache.put(cacheKey, parsed);
  }

  return { ok: true, docVersion, parsed, cacheHit, parseMs };
}

/**
 * frontmatter 原文按 frontmatterRawCharLimit 截断：超限只切在换行边界（不给半条键值），
 * 返回本次可交付的原文与被切掉的字符数。抽成独立纯函数，让 frontmatterField 保持低复杂度。
 */
function truncateFrontmatterRaw(full: string): { given: string; omitted: number } {
  const limit = CONFIG.frontmatterRawCharLimit;
  if (full.length <= limit) return { given: full, omitted: 0 };
  const cut = full.lastIndexOf("\n", limit);
  const given = full.slice(0, cut > 0 ? cut : limit);
  return { given, omitted: full.length - given.length };
}

/**
 * 文档头出口（设计 §6.1 + 裁定 19 + DESIGN 20261116 按需返回）。
 * 与 `file_meta`（文件的物理事实）、`structure`（大纲）平级的顶层字段，三键：
 * 挑出的单行键值 / 整段原文 / **未交付的字符数**。封顶各记各账，互不挤占；
 * 超限不许静默切——只报"是否截断"不算可见，丢失量必须自己站在字段里。
 *
 * `includeRaw`（DESIGN 20261116 §三）控制原文是否交付：
 * - false（默认）：不返回 `raw`，`raw_omitted_chars` = 原文全长（全没给），省下固定成本；
 * - true：返回 `raw`（仍受 frontmatterRawCharLimit 截断），`raw_omitted_chars` = 被切掉的字符数（未超限即 0）。
 * `fields` 两种模式都恒返回；无 frontmatter 时整个字段仍为 undefined（两种模式一致）。
 */
export function frontmatterField(
  p: ParsedDoc,
  includeRaw: boolean,
): { fields: Record<string, unknown>; raw?: string; raw_omitted_chars: number } | undefined {
  const raw = p.frontmatterRaw;
  if (!p.frontmatter && !raw) return undefined;
  const full = raw ?? "";
  // 默认不交原文：fields 照给，丢失量报原文全长——调用方据此判断原文有多重、要不要再要
  if (!includeRaw) return { fields: p.frontmatter ?? {}, raw_omitted_chars: full.length };
  const { given, omitted } = truncateFrontmatterRaw(full);
  return {
    fields: p.frontmatter ?? {},
    ...(given && given.trim().length > 0 ? { raw: given } : {}),
    raw_omitted_chars: omitted,
  };
}

/**
 * raw_omitted_chars > 0 时补一条补取指引（DESIGN 20261116 §三-3），按是否已交付 raw 分两态：
 * - raw 未交付（默认 false）：提示可传 frontmatter_raw=true 取全文。
 * - raw 已交付但仍有未交付（已传 true 且超 4000 上限被截断）：再传 true 是空操作，
 *   改提示按行号读取文头零散行拿到其余部分。
 * 抽成独立函数，既复用已算好的 frontmatter 出口，也让 outlineEnvelope 保持在行长闸内。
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
