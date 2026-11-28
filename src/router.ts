/**
 * 三个语义化工具的 handler（PRD §3.1、DESIGN M2.5 §11 第 0 步；AGENTS.md §2.1 禁止单工具 + action 路由）。
 *
 * 跨工具文档解析走 PRD §3.1.5 三规则：section_id 唯一性是 (文档, section_id) 二元组；
 * path 必填、恒为 path 锚定（2026-09-28 裁定 28，"会话焦点文档"机制整体退役）；
 * 版本一致性走 doc_version CAS 戳（2026-10-02 裁定 30/31：会话层退役，全面无状态）。
 * 错误策略：业务失败走 in-band 响应包装，不向协议层抛业务异常。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CONFIG } from "./config.js";
import {
  buildEnvelope,
  displayPath,
  frontmatterRawHint,
  frontmatterTruncatedHint,
  makeEnvelope,
  outlineHint,
  outlineHints,
  outlineFromLineHint,
  recordEnvelopeMetric,
  searchHint,
  sectionHint,
  sectionLineHint,
  sectionOffsetHint,
  sectionRetryHint,
  sectionStartHint,
  unfoldHint,
  type EnvelopeInput,
} from "./envelope.js";
import { cwdAnchor, type PathAnchor } from "./roots.js";
import { identityFromStat } from "./pathIdentity.js";
import { type Runtime } from "./runtime.js";
import { type MetricsSink } from "./metrics.js";
import { makeDocVersion, parseCacheKey, parsedWeight } from "./session/parseCache.js";
import { parseStructure } from "./pipeline/structureParser.js";
import { detect } from "./pipeline/formatDetector.js";
import { decodeBytes, sniffBom } from "./pipeline/textDecoder.js";
import { buildLineStarts, indexSections } from "./pipeline/sectionIndexer.js";
import { sliceLines } from "./util/text/sliceLines.js";
import {
  ordinalSuffix,
  paginateOutline,
  renderOutline,
  renderOutlineLines,
  stripPrintedOrdinal,
  stripTruncMark,
  type OutlineLimits,
  type OutlineWindow,
} from "./pipeline/outlineRender.js";
import { truncateHeading } from "./util/text/truncateHeading.js";
import { scoreStructure } from "./pipeline/structureScorer.js";
import { readPreamble, readSection, type ContentBudget, type ReadSectionPayload } from "./pipeline/sectionReader.js";
import { buildParagraphMap } from "./pipeline/paragraphMap.js";
import { buildSearchIndex, runSearch } from "./search/searchIndex.js";
import { parseQuerySyntax } from "./search/querySyntax.js";
import { fuzzyExpandable } from "./search/bm25.js";
import { formatHits, type FormattedHits } from "./search/hitFormat.js";
import { buildAllTags } from "./search/outlineTags.js";
import { wordStarts, type WordTokenizer } from "./util/text/wordTokenizer.js";
import { tokenize } from "./search/tokenizer.js";
import {
  UNVERIFIED_DOC_VERSION,
  type Envelope,
  type IndexedNode,
  type OutlineArgs,
  type ParagraphMap,
  type ParsedDoc,
  type SearchArgs,
  type SectionArgs,
  type StructureLevel,
  type ToolName,
} from "./types.js";

/** 只说明本次未比对、使用的是当前磁盘文件。正文是否交付由 error 或 payload 表达，这里不得声称已返回文件。 */
const UNVERIFIED_VERSION_NOTICE =
  "doc_version was the explicit unverified sentinel, so this call did not compare versions and used the file now on disk. Pass this response's doc_version back verbatim next time";

/**
 * 有 paragraph_map 时附的防误读 notice（DESIGN §四）：说明 clue 是从各段原文逐字摘出的片段，
 * 按 bold/link/first-sentence/top-word 优先级取第一个，**不是摘要**，仅供定位；判断段落内容以正文为准。
 */
const PARAGRAPH_MAP_NOTICE =
  "paragraph_map lists one locator per paragraph in this section: each clue is a verbatim snippet taken from that paragraph's own text (a bold phrase, link text, first sentence, or top word, in that priority order). These clues are NOT summaries; use them only to locate a paragraph, and read the delivered body to judge what a paragraph actually says";

/** 嵌套深度（根为 1），wire 的 structure.max_depth。与条目的 `level`（标题井号级）不同源 */
function maxTreeDepth(nodes: IndexedNode[]): number {
  let max = 0;
  const walk = (list: IndexedNode[], depth: number): void => {
    for (const node of list) {
      if (depth > max) max = depth;
      walk(node.children, depth + 1);
    }
  };
  walk(nodes, 1);
  return max;
}

/** 主题线索：首个根标题纯文本（剥 "# " 前缀），无标题时用文件名——降级也不丢"这是在讲什么" */
function deriveTitle(roots: IndexedNode[], absPath: string, structureLevel: StructureLevel): string {
  // 降级/纯文本的"根标题"是我们生成的段落组标签（「（段落组 1）」），拿它当文档名等于冒充（裁定 19）
  if (structureLevel !== "full") return basename(absPath);
  const first = roots[0];
  if (!first) return basename(absPath);
  // 同 plainTitle：roots[0] 由 remark 的 heading 节点给出，这里只剥它行首的井号，不用正则判定结构
  // eslint-disable-next-line smart-read/no-regex-markdown -- 输入已是 AST 认定的标题文本，仅剥显示前缀
  const text = first.title.replace(/^#+\s*/, "").trim();
  return text.length > 0 ? text : basename(absPath);
}

/**
 * 业务失败响应包装（2026-10-06 裁定 32）：失败原因落`error`，档位**照实填**。
 * `structureLevel` 由调用点按 DESIGN §3 分类表给：
 * - 已读到文档的失败（查无、游标作废、start_from_line 出界）⇒ 传该文档的真实档位；
 * - 没读到文件的失败（闸门拒读、解析失败、路径解析失败）⇒ 传 `none`（默认），那是真话。
 * 旧口径在此硬填 `plain_text`，让"坐标没对上"被读成"这份文档没结构"（裁定 32 §1.2）。
 */
function businessFailure(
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
function unresolvedFailure(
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

/** 三 handler 共用的开场：缓存清扫 → 锚定（裁定 29）；锚定失败直接给可回的失败响应包装 */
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

/**
 * 装载文档（PRD §4.2 + 裁定 2）：`stat` 定版本 → 进程级解析缓存。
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
function frontmatterField(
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
function pushFrontmatterHint(
  hints: string[],
  path: string,
  fm: ReturnType<typeof frontmatterField>,
  docVersion: string | undefined,
): void {
  if (fm === undefined || fm.raw_omitted_chars <= 0) return;
  hints.push(fm.raw !== undefined ? frontmatterTruncatedHint(path, docVersion) : frontmatterRawHint(path));
}

export async function handleOutline(args: OutlineArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  const opened = await openTarget(args, rt, anchor, "smart_read_outline");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_outline");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // 裁定 30 目录分页带戳：带 outline_from_line 续读时 doc_version 必填（zod 层已挡缺失），
  // 戳不符 ⇒ 跨页游标建立在旧版本上（目录跨页撕裂与正文同族）⇒ in-band 响应包装让它从第一页重取
  if (args.outline_from_line !== undefined && args.doc_version !== docVersion) {
    return businessFailure(
      "smart_read_outline",
      `The outline continuation cursor is invalid because doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document). Combining windows from different versions would tear the outline. This window was rejected — restart from the first window without outline_from_line`,
      [outlineHint(p.absPath)],
      rt.metricsSink,
      // 裁定 32 §3.1 第 3 项：文档已解析在手，档位是已知事实，照实填
      { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
    );
  }

  // 管线顺序钉死：先按评分折叠出呈现序列（已随文档缓存），再在序列上截窗（裁定 11）
  const limits: OutlineLimits = { maxBytes: CONFIG.outlineWindowMaxBytes, maxLines: CONFIG.outlineWindowMaxLines };
  const firstLineChars = rt.policy.convenience.outlineFirstLineChars;
  const isFirstWindow = args.outline_from_line === undefined;
  // DESIGN 20261116：frontmatter 原文按需返回，参数缺省 false（省下每次 outline 的固定成本）
  const includeFrontmatterRaw = args.frontmatter_raw === true;
  // DESIGN 20261117：教学样例按需开关，参数缺省 false（默认不附，省固定教学成本）
  const includeHints = args.include_hints === true;
  const build = (window: OutlineWindow, fromLine: number | undefined, envelopeOnly = false) =>
    outlineEnvelope({
      docVersion,
      p,
      cacheHit,
      window,
      fromLine,
      isFirstWindow,
      firstLineChars,
      parseMs,
      envelopeOnly,
      frontmatterRaw: includeFrontmatterRaw,
      includeHints,
    });
  // 主闸量的是**整次响应**的字节（裁定 22），而响应包装其余部分（frontmatter 信息区原文、评分、指南、hint）不随窗口变：
  // 撞闸时把这部分真实开销从字节闸里扣掉、重装一次。2026-09-26 审查返修：截断态翻转本身会多长
  // hint/续读提示（约百字节），"第二次只会更少"不成立——改为迭代回校，每轮按当前响应包装实算 reserve，
  // 响应包装形状最多变一次，三轮内收敛；遥测只对最终交付的响应包装记一次（弃用候选不进 metrics）。
  let window = paginateOutline(p.outline.entries, args.outline_from_line, limits, firstLineChars);
  let built = build(window, args.outline_from_line);
  for (let round = 0; round < 2; round++) {
    const bytes = Buffer.byteLength(JSON.stringify(built.envelope), "utf8");
    if (bytes <= limits.maxBytes) break;
    const reserve = bytes - Buffer.byteLength(renderOutlineLines(window.entries, firstLineChars), "utf8");
    window = paginateOutline(
      p.outline.entries,
      args.outline_from_line,
      { ...limits, maxBytes: limits.maxBytes - reserve },
      firstLineChars,
    );
    built = build(window, args.outline_from_line);
  }
  // 终局兜底（2026-10-05 本地工程台账『§三』：双闸"回校一次"没有后置断言——预留开销逼近闸值时第二轮
  // 字节预算可 ≤0，「首条无条件交付」会合法越闸）：两轮后仍越闸就退化为只给响应包装不给目录文本；
  // 续读游标照留（truncated 时 pagingNote/hint 不变），fromLine 传 undefined 以免误报"越过最后一条"
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > limits.maxBytes) {
    built = build({ ...window, entries: [] }, undefined, true);
    built.envelope.notices = [
      ...(built.envelope.notices ?? []),
      "Fixed response overhead exhausted the budget: only the envelope and metadata are returned; outline text omitted",
    ];
  }
  recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
  return finalizeEnvelope(built.envelope, opened.notice);
}

/** 盈亏节数：读 k 节走本服务更省，超过就整读更省。空文档/无节文档钳到 1 */
function breakEvenSections(p: ParsedDoc): number {
  const totalSections = p.outline.totalEntries;
  // D 取 sizeBytes（stat 的真实文件字节），与同一响应里 file_meta.size_bytes 同源——模型拿这个数做比较，
  // 判据也必须用同一个分母。不用 totalBytes：那是剥 BOM、UTF-8 解码后的字节，BOM 与非 UTF-8 文件上会分叉。
  const docBytes = p.sizeBytes;
  if (docBytes <= 0 || totalSections <= 0) return 1;
  const envelope = CONFIG.sectionEnvelopeBytes;
  return Math.max(1, Math.floor((totalSections * docBytes) / (docBytes + totalSections * envelope)));
}

/** 成本句：单复数随 k 走，单位由调用方给（section / chunk） */
function costSentence(k: number, unit: string): string {
  const kb = Math.round((CONFIG.sectionEnvelopeBytes / 1024) * 10) / 10;
  return `Each call here adds about ${kb} KB of metadata before content, so reading more than about ${k} ${unit}${k === 1 ? "" : "s"} of this file costs more than reading it whole.`;
}

/**
 * 阅读成本判据（裁定 34）：把盈亏节数算成模型能直接比较的一个数，不让模型套公式。
 * k* = N×D / (D + N×E)。走本服务读 k 节的成本是 k×(D/N) + k×E，整读是 D，两者相等时解出 k*。
 * k* 越小，这份文档越不适合渐进式读取；模型只需数它打算读几节，与印出的数字比一次。
 * 成本判据是一次性决策辅助，续读窗重复发只是每窗多付 270~370B，故只在首窗发。
 * envelopeOnly 供 40KB 兜底分支使用：那次响应连目录文本都装不下，判据同样省掉。
 */
function readingGuide(p: ParsedDoc, isFirstWindow: boolean, pagingNote: string, envelopeOnly: boolean): string {
  if (!isFirstWindow || envelopeOnly) return pagingNote.trimStart();
  if (p.structureLevel === "none")
    return `No sections were extracted from this file; reading it directly is the only option.${pagingNote}`;
  const k = breakEvenSections(p);
  // 无标题档（2026-11-14 并入 k* 分档，DESIGN 20261114_无标题文档引导并入k分档）：与有大纲文档同一套
  // 判断，只是单位换成 chunk。两档都必须先说清「目录条目是段落组、不是章节」——调用方靠这句才知道
  // 目录里那些 `(Paragraph group n)` 行没有章节语义。
  if (p.structureLevel === "paragraphs") {
    const fact = "No heading structure; content is grouped into paragraph chunks.";
    if (k >= CONFIG.outlineSmallDocThreshold) {
      return `${fact} Locate with smart_read_search, then read the matching chunk with smart_read_section. ${costSentence(k, "chunk")}${pagingNote}`;
    }
    // 与有大纲的小文档档同源：整读优先，section 退成「只读你已经知道的那一块」。目录已分页时同样不能说
    // 「别翻页」——那与紧接着的续读游标自相矛盾（该组合在默认 2MB 上限下不可达，保留为对称分支）
    const lead = pagingNote
      ? "Chunks here are individually small. For bulk reading use the built-in file reader; use smart_read_section only for a specific chunk you already know by line."
      : "Too small to page through: prefer the built-in file reader; use smart_read_section only for a specific chunk you already know by line.";
    return `${fact} ${lead} ${costSentence(k, "chunk")}${pagingNote}`;
  }
  if (k >= CONFIG.outlineSmallDocThreshold) {
    return `Targeted reading only. To locate content, call smart_read_search first, then copy a chosen outline row (heading or start line) into smart_read_section. For a full read or a general gist, use the built-in file reader instead. ${costSentence(k, "section")}${pagingNote}`;
  }
  // 目录已分页时不能说「别翻页」——那与紧接着的续读游标自相矛盾，只保留「正文小、整读更省」
  const lead = pagingNote
    ? "Sections here are individually small. For bulk reading use the built-in file reader; use this tool only for a specific section you already know by name."
    : "Too small to page through: prefer the built-in file reader, and use this tool only for a specific section you already know by name.";
  return `${lead} ${costSentence(k, "section")}${pagingNote}`;
}

/** 大纲响应的组装。撞过字节闸的响应会走多轮（handleOutline 的迭代回校），所以它必须是无副作用的纯构造 */
interface OutlineResponseInput {
  docVersion: string;
  p: ParsedDoc;
  cacheHit: boolean;
  window: OutlineWindow;
  fromLine?: number;
  isFirstWindow: boolean;
  firstLineChars: number;
  parseMs?: number;
  /** 40KB 兜底分支：连目录都装不下时，成本判据同样省掉 */
  envelopeOnly?: boolean;
  /** DESIGN 20261116：true 时交付 frontmatter 原文（受 4000 字符上限截断），false 只给 fields */
  frontmatterRaw?: boolean;
  /** DESIGN 20261117：true 时附两条固定教学样例（section + search）；false（默认）不附 */
  includeHints?: boolean;
}

function outlineEnvelope({
  docVersion,
  p,
  cacheHit,
  window,
  fromLine,
  isFirstWindow,
  firstLineChars,
  parseMs,
  envelopeOnly = false,
  frontmatterRaw = false,
  includeHints = false,
}: OutlineResponseInput): { input: EnvelopeInput; envelope: Envelope } {
  const rendered = p.outline;
  const degraded = p.structureLevel === "paragraphs";
  const totalSections = rendered.totalEntries;
  const pagingNote = window.truncated
    ? // truncated ⇒ next_outline_from_line 必非 null（paginateOutline 的不变量），原 `?? 1` 是死分支
      ` ${window.remaining_entries} outline entries remain after this window (${rendered.entries.length} in the presentation sequence; ${totalSections} sections in the document). Continue with ${outlineFromLineHint(
        p.absPath,
        window.next_outline_from_line!,
        docVersion,
      )}.`
    : "";

  const payload = {
    file_meta: {
      path: p.absPath,
      format: "markdown",
      // DESIGN 20261118：解码实际采用的编码，小写规范化，恒定出现（UTF-8 也为 "utf-8"）。只作用于 outline
      encoding: p.encoding,
      // E1 2026-10-08：原 total_tokens_estimate 删除——字节口径下它就是 size_bytes（同一把尺），
      // 保留即重复字段。全文规模看 size_bytes（stat 的真实字节数）。
      // DESIGN 20261121 语义澄清：size_bytes 是**磁盘原始字节（I/O 参考）**——随源文件编码变、衡量读盘成本；
      // 内容量看 char_count（Unicode 码点数，不随编码变）。两者分工：一个衡 I/O、一个衡内容量。
      size_bytes: p.sizeBytes,
      // DESIGN 20261121：编码无关的内容量（Unicode 码点数：同一内容 UTF-8/GBK/UTF-16 恒定）
      char_count: p.charCount,
      // DESIGN 20261121：全文总行数，与行号坐标一致（最大合法行号 = line_count）
      line_count: p.lineCount,
    },
    // 裁定 19：frontmatter 信息区与文件物理事实分家——它不是"文件的属性"，是"文档在讲什么"的免费线索
    frontmatter: frontmatterField(p, frontmatterRaw),
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(p.roots),
      truncated: window.truncated,
      // 裁定 22⑤：游标与下钻入口同一个坐标系——都是源文件行号，从 1 数
      next_outline_from_line: window.next_outline_from_line,
      remaining_entries: window.remaining_entries,
      presentation: rendered.presentation,
      // 裁定 20：大纲的对外载体是 Markdown 目录行（一行一条，井号来自原文，尾注 {起-止 子节数 规模}）
      outline: renderOutlineLines(window.entries, firstLineChars),
    },
    // 降级模式必带：伪目录不能把"这是在讲什么"弄丢（裁定 4）
    doc_meta: degraded || p.structureLevel === "none" ? { title: p.title } : undefined,
    structure_quality: p.score
      ? { score: p.score.score, strategy_hint: p.score.strategy_hint, metrics: p.score.metrics }
      : undefined,
    reading_guide: readingGuide(p, isFirstWindow, pagingNote, envelopeOnly),
  };

  const hints: string[] = [];
  if (window.truncated && window.next_outline_from_line !== null) {
    hints.push(outlineFromLineHint(p.absPath, window.next_outline_from_line, docVersion));
  }
  // DESIGN 20261116 §三-3：原文有未交付部分（默认没给，或给了但超 4000 上限被切）时，给一条可照抄的补取调用
  pushFrontmatterHint(hints, p.absPath, frontmatterField(p, frontmatterRaw), docVersion);
  // 折叠场景下展开提示排最前（2026-10-09 盲测：排在后面时 Agent 无感，把它当"自己知道的套路"）——
  // 这是该场景里最反直觉、最需要心理占有率的一条
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint(p.absPath, docVersion));
  // DESIGN 20261117：教学样例按需开关。功能型 hint（续读游标、frontmatter 补取、折叠展开）无条件保留；
  // 只有 include_hints=true 才附两条固定教学样例（section + search）。entries 为空时的 searchHint 同属教学样例。
  if (includeHints) {
    hints.push(
      ...(window.entries.length > 0
        ? outlineHints(p.absPath, window.entries[0].line_range, docVersion)
        : [searchHint(p.absPath)]),
    );
  }

  const notices: string[] = [];
  // 非 UTF-8 解码公告（DESIGN 20261116 §七）：同一文档所有窗口一致，随文档缓存；UTF-8 无此条
  if (p.encodingNotice) notices.push(p.encodingNotice);
  if (isFirstWindow) {
    notices.push(
      "Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes",
    );
    if (window.entries.some((entry) => Array.from(entry.title).length > CONFIG.outlineLineMaxChars)) {
      notices.push(
        `At least one outline title was truncated to ${CONFIG.outlineLineMaxChars} code points with a visible suffix; the truncated title remains valid when copied back as heading`,
      );
    }
  }
  if (rendered.presentation.form !== "tree" || rendered.presentation.folded_below_level !== null) {
    const folded = rendered.presentation.folded_below_level;
    notices.push(
      `Presentation is ${rendered.presentation.form}.${folded !== null ? ` folded_below_level=${folded}: deeper subsections are omitted by default; children_count reports direct children on the parent row. Exception: when smart_read_section would truncate a parent's direct-child list, all of those direct children remain in the outline at any depth; descendants are reconsidered per parent` : ""}`,
    );
  }
  if (fromLine !== undefined && rendered.entries.length > 0 && window.entries.length === 0) {
    const lastLine = rendered.entries[rendered.entries.length - 1].line_range[0];
    notices.push(
      `outline_from_line=${fromLine} is beyond the final outline entry (which starts at line ${lastLine}); no content returned`,
    );
  }
  if (p.structureLevel === "none" && p.structureLevelReason) notices.push(p.structureLevelReason);
  const input: EnvelopeInput = {
    tool: "smart_read_outline",
    docVersion,
    structureLevel: p.structureLevel,
    structureLevelReason: p.structureLevelReason,
    payload,
    // DESIGN 20261117：关了教学样例且无功能 hint 时，next_actions_hint 整体省略（省到底），不回流空数组
    nextActionsHint: hints.length > 0 ? hints : undefined,
    notices: notices.length > 0 ? notices : undefined,
    truncated: window.truncated,
    cacheHit,
    path: p.absPath,
    sizeBytes: p.sizeBytes,
    continueCursor: window.next_outline_from_line ?? undefined,
    parseMs,
    presentation: `${rendered.presentation.form}/${rendered.presentation.encoding}`,
    score: p.score?.score,
  };
  return { input, envelope: buildEnvelope(input) };
}

/**
 * depth=0 单跳是否装不下某节的直接内容（2026-11-17 双闸）：字节或码元任一超预算即会截断，需提示 sfl 中点入场。
 * 先看已缓存的 directBytes（够大直接判）；字节未超再按码点数复核——此时直接内容 ≤ 字节闸，
 * 切片与码点计数成本有界（仅对首个命中的属主节各一次）。
 */
function directContentExceedsOneCallBudget(p: ParsedDoc, node: IndexedNode): boolean {
  if (node.meta.directBytes > CONFIG.sectionByteBudget) return true;
  const text = sliceLines(p.source, p.lineStarts, node.lineRange[0], node.meta.directEndLine);
  return Array.from(text).length > CONFIG.sectionByteBudgetMaxCodepoints;
}

/** 行号 → 章节：落在哪一节就取哪一节，多层嵌套时取最深的那一节（裁定 20 的"锚点"语义） */
function sectionAtLine(roots: IndexedNode[], line: number): IndexedNode | undefined {
  let best: IndexedNode | undefined;
  const walk = (nodes: IndexedNode[]): void => {
    for (const node of nodes) {
      const [start, end] = node.lineRange;
      if (line >= start && line <= end) {
        best = node;
        walk(node.children);
      }
    }
  };
  walk(roots);
  return best;
}

/**
 * 文档顺序（前序扁平序列）里的下一节（裁定 25：读完叶子节时 hint 指它，不再指 status）。
 * 索引进程的 collectFlat 就是这个序列，但它不进缓存——这里在 roots 上前序走一遍现找，
 * O(节数) 指针跳转，与 locateSection 的标题比对同量级。已是全文最后一节时返回 undefined。
 */
function nextInDocOrder(roots: IndexedNode[], node: IndexedNode): IndexedNode | undefined {
  let prev: IndexedNode | undefined;
  let nxt: IndexedNode | undefined;
  const walk = (nodes: IndexedNode[]): void => {
    for (const n of nodes) {
      if (nxt !== undefined) return;
      if (prev === node) {
        nxt = n;
        return;
      }
      prev = n;
      walk(n.children);
    }
  };
  walk(roots);
  return nxt;
}

/**
 * 跳过 node 整棵子树后的下一个标题（先根序里 node 子树之后访问的第一个节点）。
 * 与 nextInDocOrder 的分工：后者是严格先根后继——对容器节返回第一个子节（「往下展开」）；
 * 本函数是兄弟后继——对容器节返回子树之后的首个标题（「顺序读完往后翻」），对叶子节两者恒等。
 * 三态回传（2026-10-10 对抗审查红项修复：初版把「本层无右兄弟」的 undefined 当已找到上抛，
 * 嵌套末容器——如 甲一乙——会丢掉祖先层的 甲二）：NOT_FOUND=node 不在本子树；EXHAUSTED=node
 * 在本子树且子树后本层再无兄弟——上层收到 EXHAUSTED 在**自己这层**的余下兄弟里接着找，逐层接力。
 */
function nextAfterSubtree(roots: IndexedNode[], node: IndexedNode): IndexedNode | undefined {
  const NOT_FOUND = Symbol("not-found");
  const EXHAUSTED = Symbol("exhausted");
  const walk = (nodes: IndexedNode[]): IndexedNode | typeof NOT_FOUND | typeof EXHAUSTED => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n === node) return nodes[i + 1] ?? EXHAUSTED;
      if (n.children.length > 0) {
        const r = walk(n.children);
        if (r === NOT_FOUND) continue;
        if (r === EXHAUSTED) return nodes[i + 1] ?? EXHAUSTED;
        return r;
      }
    }
    return NOT_FOUND;
  };
  const r = walk(roots);
  return r === NOT_FOUND || r === EXHAUSTED ? undefined : r;
}

/** 空白字符判定用集合而不是正则：§2.3 的门禁规则会拦"行首井号"式正则，这里也就不留歧义 */
const SPACE_CHARS = new Set([" ", "\t", "\n", "\r", "\v", "\f"]);

/** 只剥"`#` 串后紧跟空白"这一种行首标记；剥不动就原样返回（`#define 用法` 那种文字性井号属于此类） */
function stripMarker(t: string): string {
  let i = 0;
  while (i < t.length && t[i] === "#") i++;
  if (i === 0 || i >= t.length || !SPACE_CHARS.has(t[i])) return t;
  while (i < t.length && SPACE_CHARS.has(t[i])) i++;
  return t.slice(i).trim();
}

/**
 * 标题的两种形态（裁定 24）。调用方抄回来的可能是**整行**（带 ATX 井号），也可能只是标题文字，
 * 两者必须等价——但只认"`#` 串后面紧跟空白"这一种标记（CommonMark 规定闭合井号前也要有空格），
 * 否则标题本身以 `#` 开头的那些（`#define 用法`）会被削掉一层，反过来又与别的节撞名。
 * `text` 是原样那一行，`stripped` 是去掉标记后的标题文字；截断尾巴先摘掉（抄回来的就是被截的样子）。
 */
function headingForms(raw: string): { text: string; stripped: string } {
  // 同族截断标记先摘（任意闸值：大纲行 2000、section 元数据 200、section_path 整链 2000——
  // 2026-10-09 台账 P1-11 起这三处都可能被抄回来）
  const t = stripTruncMark(raw.trim()).trim();
  return { text: t, stripped: stripMarker(t) };
}

/**
 * 标题的**剥自印层**候选（裁定 27 第四级 + 2026-11-22 DESIGN 高重复标题文档适配 §三）。
 * 从目录行最外层往里逐层剥我们自印的格式，每层产出一个可再比的形态：
 * ① 整行抄回来 ⇒ 先剥 ` [tags]` 与 `{起-止 子节数 规模}` 尾注（裁定 27）；
 * ② 再剥同名节显示序号 ` (n)`（第 2 个起才印），并把 n 带出去做出现次序消歧；
 * ③ 最后剥截断标记（超长标题被截后印的可见后缀）。
 *
 * **plain（剥尾注后的原题）排在带序号形态之前**（2026-11-22 审查返修）：真标题可以字面以
 * ` (n)` 结尾（`## 步骤 (2)`），同父又有重复组时，`步骤 (2)` 既可能是那节的**真名**、
 * 也可能是重复组第 2 个的**显示序号**。先试 plain：真标题节在那里逐字命中就落定；
 * plain 全落空才用带序号形态去认重复组。反过来的次序会让真标题被误剥到重复组第 n 节、静默无提示。
 *
 * 只产出**比原文短**的形态；调用方先原样对、全落空才用这一串（真标题恰好撞自印格式时原样优先）。
 */
function peeledHeadingForms(raw: string): Array<{ text: string; ordinal: number | null }> {
  const tail = stripPrintedTail(raw);
  const bases = tail !== null ? [tail, raw.trim()] : [raw.trim()];
  const withOrdinal: Array<{ text: string; ordinal: number | null }> = [];
  const plain: Array<{ text: string; ordinal: number | null }> = [];
  for (const base of bases) {
    const { text, ordinal } = stripPrintedOrdinal(base);
    if (ordinal === null) continue;
    withOrdinal.push({ text, ordinal });
    // 序号之后可能还压着截断标记（`标题...(over N code points; truncated) (2)`）——一并剥掉再比
    const untruncated = stripTruncMark(text).trim();
    if (untruncated !== text.trim() && untruncated !== "") withOrdinal.push({ text: untruncated, ordinal });
  }
  // plain 先试：抄回来的原题若能逐字命中某节，那它更可能是真标题而不是"序号显示"
  for (const base of bases) plain.push({ text: base, ordinal: null });
  return [...plain, ...withOrdinal];
}

/**
 * 目录行尾注里印的起始行（裁定 27 的印刷格式：` {起-止 子节数 规模}`，其后可能还跟 ` [tags]`）。
 * 没带我们印的尾注即 undefined。**它是整行照抄时最权威的坐标**（裁定 24：尾注里的行号就是源文件
 * 真实印出的定位凭据），所以剥层重对时先拿它做一次精确对位，再谈"标题像不像"。
 */
function printedTailStartLine(raw: string): number | undefined {
  let t = raw.trim();
  // 印刷端按"标题 → 尾注 → tags"拼装（outlineRender.outlineLine），这里倒着先摘 tags 段
  if (t.endsWith("]")) {
    const open = t.lastIndexOf("[");
    if (open > 0 && t[open - 1] === " " && !t.slice(open + 1, -1).includes("]")) t = t.slice(0, open - 1).trim();
  }
  if (!t.endsWith("}")) return undefined;
  const open = t.lastIndexOf("{");
  if (open <= 0 || t[open - 1] !== " ") return undefined;
  const inner = t.slice(open + 1, -1);
  if (!PRINTED_NOTE_INNER.test(inner)) return undefined;
  return Number(inner.slice(0, inner.indexOf("-")));
}

/** 节点侧的 `stripped` 按 `level` 剥它该带的那几个井号——井号数是 mdast 给的真值，不在字符串上重猜结构 */
function nodeForms(node: IndexedNode): { text: string; stripped: string } {
  const text = stripTruncMark(node.title.trim()).trim();
  const marker = "#".repeat(node.level);
  const stripped = text.startsWith(marker) ? text.slice(marker.length).trimStart() : text;
  return { text, stripped };
}

const nodeHeading = (node: IndexedNode): string => nodeForms(node).stripped;

/**
 * 失败/提示文案里回声节标题的统一限长（2026-10-09 台账 P1-11）：node.title 是标题行原文、
 * 长度只受文件上限约束，6000 码位标题进 miss/notice 文本就是 18 KB 一条。截断带同族可见标记。
 * 2026-11-22 起带上目录行印的显示序号——失败响应里给出的候选必须与目录上印的逐字一致，
 * 抄回来才定位得到（`Tool: read (2)`）；第 1 个与普通节不带后缀。
 */
const echoTitle = (text: string): string => truncateHeading(text, CONFIG.sectionMetaTitleChars);

const nodeDisplayTitle = (node: IndexedNode): string =>
  echoTitle(nodeHeading(node)) + ordinalSuffix(node.meta.titleOrdinal ?? 1);

const headingLabel = (node: IndexedNode): string => `"${nodeDisplayTitle(node)}" at line ${node.lineRange[0]}`;

/** 与给定行号最近的一节（区间外的垂直距离优先，等距取靠前的）——查无时要能给"可抄的坐标" */
function nearestNode(nodes: IndexedNode[], line: number): IndexedNode | undefined {
  const distance = (n: IndexedNode): number =>
    line < n.lineRange[0] ? n.lineRange[0] - line : line > n.lineRange[1] ? line - n.lineRange[1] : 0;
  return [...nodes].sort((a, b) => distance(a) - distance(b) || a.lineRange[0] - b.lineRange[0])[0];
}

/**
 * 可抄坐标串（裁定 32 §6.2）：只印 `section_line`（= 入参名，照抄即成功）。
 * 结束行不再印成`upto=`——该入参已删，照抄会吃 zod strict -32602；它仍在目录行尾注 {起-止} 里可读。
 */
const copyableRanges = (nodes: IndexedNode[], limit: number): string =>
  [...nodes]
    .sort((a, b) => a.lineRange[0] - b.lineRange[0])
    .slice(0, limit)
    .map((n) => `section_line=${n.lineRange[0]}`)
    .join(" or ");

type Located = { node: IndexedNode; notices: string[] } | { miss: string };

/**
 * 尾注内芯的印刷格式（裁定 27）：`起-止 子节数 规模` 三段，规模直印 UTF-8 字节数（2026-10-09 起 k 缩写形废止）。
 * 判定对象是我们自己印在目录行尾的提示（非 Markdown 结构），不在 §2.3 红线内；正则里也没有门禁盯的结构片段。
 */
const PRINTED_NOTE_INNER = /^\d+-\d+ \d+ \d+$/;

/**
 * 剥掉目录行尾我们自印的两段提示（裁定 27 第四级的剥子）：` {起-止 子节数 规模}` 尾注与可选的 ` [tags]`。
 * 剥法以印刷源头为准——outlineRender.outlineLine 按"标题 → 尾注 → tags"拼装，这里倒过来从字符串末尾
 * 先剥 tags 再剥尾注；尾注内芯必须严格符合印刷格式（全数字三段），tags 段内不得再有方括号，对不上就一个
 * 字符都不动：真标题自带的 `{experimental}` 这类结尾不是我们的产品，剥了就是改写调用方的输入。
 * 返回 null = 没带我们印的尾巴（或剥完只剩空白），调用方据此跳过重对。
 */
function stripPrintedTail(raw: string): string | null {
  let t = raw.trim();
  let stripped = false;
  if (t.endsWith("]")) {
    const open = t.lastIndexOf("[");
    // tags 段印作 ` [词, 词]`（词表出自 tokenizer，不含方括号）；段内再出现 `]` 就不是我们的产品
    if (open > 0 && t[open - 1] === " " && !t.slice(open + 1, -1).includes("]")) {
      t = t.slice(0, open - 1);
      stripped = true;
    }
  }
  if (t.endsWith("}")) {
    const open = t.lastIndexOf("{");
    if (open > 0 && t[open - 1] === " " && PRINTED_NOTE_INNER.test(t.slice(open + 1, -1))) {
      t = t.slice(0, open - 1);
      stripped = true;
    }
  }
  const bare = t.trim();
  return stripped && bare !== "" ? bare : null;
}

/** 标题比对：三级判定（整行照抄 → 只要标题文字 → 前缀），加上"只当候选"的反向一级 */
function matchByHeading(nodes: IndexedNode[], want: { text: string; stripped: string }): IndexedNode[] {
  const forms = (n: IndexedNode): string[] => {
    const have = nodeForms(n);
    return [have.text, have.stripped];
  };
  const same = (n: IndexedNode): boolean => forms(n).includes(want.text);
  const titled = (n: IndexedNode): boolean => forms(n).includes(want.stripped);
  const forward = (n: IndexedNode): boolean =>
    forms(n).some((have) => have.startsWith(want.text) || have.startsWith(want.stripped));
  const whole = nodes.filter(same);
  if (whole.length > 0) return whole;
  const byTitle = nodes.filter(titled);
  if (byTitle.length > 0) return byTitle;
  return nodes.filter(forward);
}

/** 反向命中（抄回来的比目录上印的还长）只当候选，不直接读：它更可能是另一节的近似名，读了就是静默给错 */
function headingCandidates(nodes: IndexedNode[], want: { text: string; stripped: string }): IndexedNode[] {
  const limit = CONFIG.headingCandidateMax;
  const reverse = nodes.filter((n) => {
    const have = nodeForms(n);
    return want.text.startsWith(have.text) || want.stripped.startsWith(have.stripped);
  });
  const pool = reverse.length > 0 ? reverse : nodes.filter((n) => nodeHeading(n).includes(want.stripped));
  return pool.slice(0, limit);
}

/** 多解时用行号就近消歧，**要求严格更近**；消不了返回原清单（调用方据此回候选） */
function disambiguate(picked: IndexedNode[], line: number | undefined): IndexedNode[] {
  if (picked.length < 2 || line === undefined) return picked;
  const byDistance = [...picked].sort((a, b) => Math.abs(a.lineRange[0] - line) - Math.abs(b.lineRange[0] - line));
  const nearest = byDistance[0];
  const runnerUp = byDistance[1];
  return Math.abs(nearest.lineRange[0] - line) < Math.abs(runnerUp.lineRange[0] - line) ? [nearest] : picked;
}

/**
 * 按自印序号消歧（2026-11-22 DESIGN 高重复标题文档适配 §三）：`Tool: read (2)` 只留**第 2 次出现**的那节。
 * 序号来自索引期的 `titleOrdinal`（与目录行印刷同一真源），所以"目录上印的"与"匹配时认的"不可能分叉。
 * 命中的节点里没有该次序时返回空数组——那是真查无，不退回"按标题给一堆候选"（调用方会走到 miss）。
 */
function byOrdinal(picked: IndexedNode[], ordinal: number): IndexedNode[] {
  return picked.filter((n) => (n.meta.titleOrdinal ?? 1) === ordinal);
}

const byLineAsc = (nodes: IndexedNode[]): IndexedNode[] => [...nodes].sort((a, b) => a.lineRange[0] - b.lineRange[0]);

/**
 * 尾注坐标那节的标题是否与整行标题**在剥掉自印序号后逐字相等**（2026-11-22 审查返修）。
 *
 * 这里刻意比 `matchByHeading` 严：那一级含"前缀相等"，而 `步骤 (2)` 正是 `步骤` 的前缀延展，
 * 用前缀判会让"重复组第 2 个的整行"（标题 `步骤`、尾注指向它自己）被真标题 `步骤 (2)` 抢走。
 * 逐字相等则两个方向各归各位：真标题节标题就是 `步骤 (2)`、重复组那节标题是 `步骤`。
 */
function printedTitleAgrees(node: IndexedNode, tail: string): boolean {
  const have = nodeForms(node);
  const { text: bare } = stripPrintedOrdinal(tail.trim());
  const want = headingForms(bare);
  return [have.text, have.stripped].some((h) => h === want.text || h === want.stripped);
}

/**
 * 剥自印层后重对（裁定 27 第四级 + 2026-11-22 序号）。
 *
 * 两条候选来源，按"证据强度"排序：
 * ① **整行自带的尾注 `{起-止}`**（`printedTailStartLine`）：行号是源文件真实印出的坐标，
 *    整行照抄时它最权威——只要有一节的起始行等于它，就是它（裁定 24「尾注里的行号是定位凭据」）。
 *    这一条同时解掉两个方向相反的病：
 *    - 真标题字面以 ` (n)` 结尾（`## 步骤 (2)`）：它的整行尾注指向它自己，不会被"剥序号"误剥到重复组第 n 节；
 *    - 重复组第 n 个（目录上印 `步骤 (2)`）：它的整行尾注指向它自己，不会被 plain 形态误判成真标题那节。
 * ② 逐层剥自印格式（尾注 / tags / 显示序号 / 截断标记）后按标题重对，**带序号的形态优先**
 *    （抄回来的 `Tool: read (2)` 最具体的解释就是"第 2 次出现"；退化成不带序号只会退回一堆候选）。
 * 每层都先按出现次序（若带 `(n)`）筛，再按行号就近——消不掉就返回多解清单（不猜）。
 */
function matchPeeled(
  nodes: IndexedNode[],
  raw: string,
  line: number | undefined,
): { picked: IndexedNode[]; effective: { text: string; stripped: string } } | null {
  // ① 整行尾注坐标优先（整行照抄时最权威的凭据）
  const tailStart = printedTailStartLine(raw);
  if (tailStart !== undefined) {
    const atTail = nodes.filter((n) => n.lineRange[0] === tailStart);
    const tail = stripPrintedTail(raw);
    if (atTail.length === 1 && tail !== null && printedTitleAgrees(atTail[0], tail)) {
      return { picked: atTail, effective: headingForms(tail) };
    }
  }
  // ② 逐层剥自印格式后按标题重对
  for (const peeled of peeledHeadingForms(raw)) {
    const reWant = headingForms(peeled.text);
    if (reWant.stripped === "") continue;
    let rePicked = matchByHeading(nodes, reWant);
    if (rePicked.length === 0) continue;
    if (peeled.ordinal !== null) rePicked = byOrdinal(rePicked, peeled.ordinal);
    if (rePicked.length === 0) continue;
    return { picked: disambiguate(rePicked, line), effective: reWant };
  }
  return null;
}

/**
 * 按标题定位（裁定 24 的主路径；裁定 27 加第四级——三级全落空后剥自印尾注再完整跑一遍；
 * 2026-11-22 加同名节显示序号：` (n)` 属自印格式，剥尾时一并剥掉，再按剥后原题 + 出现次序消歧）。
 */
function resolveByHeading(
  p: ParsedDoc,
  nodes: IndexedNode[],
  args: SectionArgs,
): { node?: IndexedNode; miss?: string } {
  const want = headingForms(args.heading!);
  if (want.stripped === "")
    return {
      miss: "heading is empty: copy the title text from an outline row (ATX # markers are optional), or use section_line=<start_line>",
    };
  let effective = want;
  let picked = disambiguate(matchByHeading(nodes, effective), args.section_line);
  if (picked.length === 0) {
    // 先原样对、全落空才剥了重对——真标题恰好撞尾注格式（如 `配置 {5-20 2 332}`）时
    // 原样优先命中它自己，不会被误剥。剥尾只剥我们自印的格式（尾注 / tags / 显示序号 / 截断标记），
    // 普通超长文字不受影响（"只进候选"底线不动）
    const peeled = matchPeeled(nodes, args.heading!, args.section_line);
    if (peeled !== null) {
      effective = peeled.effective;
      picked = peeled.picked;
    }
  }
  if (picked.length === 0) {
    const near = headingCandidates(nodes, want);
    return {
      miss: `No section in ${displayPath(p.absPath)} matches heading "${echoTitle(want.stripped)}".${
        near.length > 0 ? ` Similar candidates: ${byLineAsc(near).map(headingLabel).join("; ")}.` : ""
      } Copyable coordinates from the first outline entries: ${copyableRanges(byLineAsc(nodes), 3)}. Copy one coordinate, or fetch the outline again`,
    };
  }
  if (picked.length > 1) {
    // 候选按行号升序：`p.index` 是自底向上装配的，不排会输出"第 5 行、第 1 行"这种倒挂清单
    const listed = byLineAsc(picked);
    return {
      miss: `Heading "${echoTitle(effective.stripped)}" matched ${listed.length} candidate sections in ${displayPath(p.absPath)}: ${listed
        .slice(0, CONFIG.headingCandidateMax)
        .map(headingLabel)
        .join(
          "; ",
        )}. Also pass the outline row's start line (section_line=…) to disambiguate; the server will not guess`,
    };
  }
  return { node: picked[0] };
}

/** 按行号定位（无第二定位凭据可对账） */
function resolveByLine(p: ParsedDoc, nodes: IndexedNode[], line: number): { node?: IndexedNode; miss?: string } {
  const node = sectionAtLine(p.roots, line);
  if (node) return { node };
  // 节与节之间没有缝，落空只可能是首标题前的空白、超出全文，或降级文档的段组缝隙。
  // 三种都报"最近一节的完整区间"才叫可抄——只报起始行会指向一个并不存在的入口
  const near = nearestNode(nodes, line);
  return {
    miss: near
      ? `Line ${line} is outside every section range in ${displayPath(p.absPath)} (${p.lineStarts.length} lines total). The nearest section is "${echoTitle(nodeHeading(near))}"; copy section_line=${near.lineRange[0]} (its range is lines ${near.lineRange[0]}-${near.lineRange[1]}), or fetch the outline again`
      : `No content can be located at line ${line}: ${displayPath(p.absPath)} has no locatable sections (${p.lineStarts.length} lines total); fetch the outline again`,
  };
}

/**
 * 定位一节（裁定 24）。标题优先、行号当校验：文件改动后标题比行号稳，而漂移恰恰是要报的东西。
 * 三态里的"坐标对不上"不拒读——把新坐标写进 notices，要不要重取整份大纲由调用方判断。
 *
 * 2026-10-06 裁定 32 §7改判裁定 30 的三分叉：**戳不符不再软照读**，由调用方在上游拦掉并回失败响应包装。
 * 真实戳一致才走到这里，才有资格说"文件版本没变"。2026-11-13 的 unverified 哨兵也走到这里，但那是跳过比对，
 * 不是戳一致，不得再说那句话。
 */
function mismatchedCoordinate(args: SectionArgs, start: number, end: number): string | undefined {
  const line = args.section_line;
  if (line !== undefined && (line < start || line > end)) return `line ${line}`;
  if (args.heading !== undefined && line !== undefined && line !== start) return `line ${line}`;
  return undefined;
}

function coordinateDriftNotice(node: IndexedNode, wrong: string, versionSkipped: boolean): string {
  // 戳与当前一致才有资格说"文件版本没变"（裁定 32 §7.2）。哨兵路径没有比对，只报当前范围。
  const versionClause = versionSkipped
    ? "doc_version was not compared"
    : "the file version is unchanged because doc_version matches the current version";
  const [start, end] = node.lineRange;
  return `The supplied coordinate (${wrong}) does not match this section's current coordinates (${versionClause}): "${echoTitle(nodeHeading(node))}" now spans lines ${start}-${end}; content was read anyway`;
}

function locateSection(p: ParsedDoc, args: SectionArgs, versionSkipped = false): Located {
  const notices: string[] = [];
  const nodes = Array.from(p.index.values());

  // 两个定位凭据都缺的情形在协议层已被 zod refine 拦成 -32602（server.ts section schema），
  // 2026-10-06 裁定 32 §6.4 判为死代码删除：这里的 `!` 只为类型收窄，不是可达分支。
  const resolved =
    args.heading !== undefined ? resolveByHeading(p, nodes, args) : resolveByLine(p, nodes, args.section_line!);
  if (resolved.miss !== undefined) return { miss: resolved.miss };
  const node = resolved.node!;
  const wrong = mismatchedCoordinate(args, node.lineRange[0], node.lineRange[1]);
  if (wrong !== undefined) notices.push(coordinateDriftNotice(node, wrong, versionSkipped));
  return { node, notices };
}

interface SectionEnvelopeOptions {
  docVersion: string;
  payload: unknown;
  hints: string[];
  notices: string[];
  truncated: boolean;
  cacheHit: boolean;
  continueCursor?: number;
  parseMs?: number;
}

/** section 两个出口共用的纯输入构造；最终序列化回校的候选响应不得提前写遥测。 */
function sectionEnvelopeInput(p: ParsedDoc, opts: SectionEnvelopeOptions): EnvelopeInput {
  // 非 UTF-8 解码公告（DESIGN 20261116 §七）：置顶，UTF-8 无此条；与本次定位/续读 notice 并列
  const notices = p.encodingNotice ? [p.encodingNotice, ...opts.notices] : opts.notices;
  return {
    tool: "smart_read_section",
    docVersion: opts.docVersion,
    structureLevel: p.structureLevel,
    structureLevelReason: p.structureLevelReason,
    payload: opts.payload,
    nextActionsHint: opts.hints,
    notices: notices.length > 0 ? notices : undefined,
    truncated: opts.truncated,
    cacheHit: opts.cacheHit,
    path: p.absPath,
    sizeBytes: p.sizeBytes,
    continueCursor: opts.continueCursor,
    parseMs: opts.parseMs,
  };
}

/** section 两个出口（文头零散行 / 正常节）共用的响应包装骨架：两路的差异只在 payload/hints/notices/continueCursor */
function sectionEnvelope(p: ParsedDoc, opts: SectionEnvelopeOptions, sink: MetricsSink): Envelope {
  return makeEnvelope(sectionEnvelopeInput(p, opts), sink);
}

interface SectionCandidateContext {
  p: ParsedDoc;
  node: IndexedNode;
  docVersion: string;
  depth: number;
  effectiveOffset: number | undefined;
  startHints: string[];
  locateNotices: string[];
  startNotices: string[];
  versionNotice?: string;
  cacheHit: boolean;
  parseMs?: number;
  anchorNotice?: string;
  /** paragraph_map 词频兜底用的词级切词器（复用 Runtime.tagTokenizer，与 tags 同一策略） */
  tokenizer: WordTokenizer;
  /** 词频过滤 ② 的文档级 df 材料（SearchIndex 已有，直接引用不算新开销） */
  wordDocFreq: ReadonlyMap<string, number>;
  docCount: number;
}

function sectionBaseHints(context: SectionCandidateContext, payload: ReadSectionPayload): string[] {
  const { p, node, docVersion, startHints } = context;
  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [
      sectionOffsetHint(p.absPath, node.lineRange, payload.next_content_offset, docVersion),
      // sfl 落进子节且本节同时被截断时，子节定位凭据不能因续读 hint 优先而指空。
      ...startHints,
      searchHint(p.absPath),
    ];
  } else if (startHints.length > 0) {
    hints = [...startHints, searchHint(p.absPath)];
  } else if (node.children.length > 0) {
    const nxt = nextAfterSubtree(p.roots, node);
    hints = [
      sectionHint(p.absPath, node.children[0].lineRange, 0, docVersion),
      ...(nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : []),
      searchHint(p.absPath),
    ];
  } else {
    const nxt = nextInDocOrder(p.roots, node);
    hints = nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : [searchHint(p.absPath)];
  }

  return hints;
}

function sectionResponseHints(context: SectionCandidateContext, payload: ReadSectionPayload): string[] {
  const hints = sectionBaseHints(context, payload);
  if (!payload.children_truncated || payload.children_outline_from_line === null) return hints;
  // 找回被省略子节的唯一导航路径不能被尾随 search 淹没；正文续读与 start_from_line 提示仍保持原优先级。
  const recovery = outlineFromLineHint(context.p.absPath, payload.children_outline_from_line, context.docVersion);
  const trailingSearch = hints.at(-1)?.startsWith("smart_read_search(") ?? false;
  hints.splice(trailingSearch ? hints.length - 1 : hints.length, 0, recovery);
  return hints;
}

function buildSectionCandidate(contentBudget: ContentBudget, context: SectionCandidateContext) {
  const { p, node, docVersion, depth, effectiveOffset, cacheHit, parseMs } = context;
  const read = readSection(node, p.index, p.source, p.lineStarts, depth, effectiveOffset, contentBudget);
  const notices = [...read.notices];
  let payload = read.payload;

  // 平铺超长节段落线索菜单（2026-11-18 DESIGN 方案乙）：仅在本节被预算截断且**无真子节**时附上。
  // 降级段落组（chunk）本身就是按段落封的组、菜单无增量信息，不发。有子节的节靠 children 导航。
  // 段落边界取文档解析期的根级段落区间，只对被采样段落各解析一次小切片；同一文档版本下按 section_id 记忆。
  if (payload.truncated && node.children.length === 0 && !node.meta.isChunk) {
    const cache = (p.paragraphMapCache ??= new Map<string, ParagraphMap | undefined>());
    if (!cache.has(node.id)) {
      cache.set(
        node.id,
        buildParagraphMap(
          p.source,
          p.lineStarts,
          {
            startLine: node.lineRange[0],
            endLine: node.meta.directEndLine,
            tokenizer: context.tokenizer,
            wordDocFreq: context.wordDocFreq,
            docCount: context.docCount,
          },
          p.paragraphSpans,
        ),
      );
    }
    const paragraphMap = cache.get(node.id);
    if (paragraphMap) {
      payload = { ...payload, paragraph_map: paragraphMap };
      notices.push(PARAGRAPH_MAP_NOTICE);
    }
  }

  const input = sectionEnvelopeInput(p, {
    docVersion,
    payload,
    hints: sectionResponseHints(context, payload),
    notices: [...context.locateNotices, ...context.startNotices, ...notices],
    truncated: payload.truncated,
    cacheHit,
    continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
    parseMs,
  });
  return {
    payload,
    input,
    envelope: finalizeEnvelope(buildEnvelope(input), context.anchorNotice, context.versionNotice),
  };
}

/**
 * start_from_line → content_offset（2026-10-04 P4 巨节中点入场）：落点行所在段落的起点在
 * 片段文本（spanStartLine 起拼）里的偏移——段首回退使切点仍是段落边界，不碰反模式 4。
 * 返回偏移与段首行号（写 notice 用）；落点行就在片段首段时偏移为 0（没有截头，调用方不加 notice）。
 */
function paragraphStartOffset(
  source: string,
  lineStarts: number[],
  spanStartLine: number,
  spanEndLine: number,
  targetLine: number,
): { offset: number; paraLine: number } {
  const span = sliceLines(source, lineStarts, spanStartLine, spanEndLine);
  const rel = lineStarts[targetLine - 1] - lineStarts[spanStartLine - 1];
  // 段间隔兼容 CRLF（2026-10-06 P0-3 修复）：CRLF 文档的段间隔是 \r\n\r\n，只找 \n\n 永不命中
  const lfBoundary = span.lastIndexOf("\n\n", rel - 1);
  const crlfBoundary = span.lastIndexOf("\r\n\r\n", rel - 1);
  const offset = crlfBoundary > lfBoundary ? crlfBoundary + 4 : lfBoundary === -1 ? 0 : lfBoundary + 2;
  const paraLine = spanStartLine + (span.slice(0, offset).match(/\n/g)?.length ?? 0);
  return { offset, paraLine };
}

export async function handleSection(args: SectionArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  const opened = await openTarget(args, rt, anchor, "smart_read_section");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_section");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // 2026-11-13：只有完整字符串 "unverified" 跳过比对。大小写、首尾空白与 latest 仍是普通不符戳。
  // 响应仍回带真实戳，hint 不印哨兵。真实戳一致时不多发这条 notice。
  const versionNotice = args.doc_version === UNVERIFIED_DOC_VERSION ? UNVERIFIED_VERSION_NOTICE : undefined;
  // 2026-10-06 裁定 32 §7（改判裁定 30 的三分叉）：doc_version 与当前版本不符时**一律回业务失败响应**，
  // 无论带的是定位凭据还是任何游标参数。软照读机制整体删除（§7.2）——
  // 旧口径让 Agent 拿着过期目录读新文件还只收一条 notice，白烧一轮且内容可能错。
  // 不归因措辞保留："文件改了"与"戳来自别份文档"服务端分不出来，两种可能都摆给调用方。
  if (versionNotice === undefined && args.doc_version !== docVersion) {
    // 第三参数省略：不符戳不是哨兵，不得加 unverified notice。只保留 cwd 锚定说明。
    return finalizeEnvelope(
      businessFailure(
        "smart_read_section",
        `doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document); this call was rejected. Using old coordinates or continuation cursors on the current version could return mismatched content. Fetch the outline again to obtain the current doc_version, then retry`,
        [outlineHint(p.absPath)],
        rt.metricsSink,
        // 裁定 32 §3.1：当前版本已解析在手，档位照实填（不归因于失败这件事本身）
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      ),
      opened.notice,
    );
  }

  // 文头零散行读取（2026-09-27 裁定①）：行号落在首标题之前（frontmatter 信息区与无属主行）时直接返回
  // 该区域原文——它不是章节（无 id/路径/面包屑），但 search 印出的行号必须是有效定位凭据，不许吃查无响应包装。
  // 只在"纯按行号定位"时进入：带了 heading 就由标题定位，section_line 退回顾有的校验角色。
  const preambleEnd = (p.roots[0]?.lineRange[0] ?? 1) - 1;
  if (
    args.heading === undefined &&
    args.section_line !== undefined &&
    args.section_line >= 1 &&
    args.section_line <= preambleEnd
  ) {
    // start_from_line 同穿线（P4）：落点只许在文头零散行内；与 content_offset 同给时 offset 胜
    let preambleOffset = args.content_offset;
    const preambleNotices: string[] = [];
    if (args.start_from_line !== undefined) {
      if (args.content_offset !== undefined) {
        preambleNotices.push(
          `start_from_line=${args.start_from_line} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
        );
      } else if (args.start_from_line > preambleEnd) {
        return finalizeEnvelope(
          businessFailure(
            "smart_read_section",
            `start_from_line=${args.start_from_line} is outside the preamble (lines 1-${preambleEnd}). It must fall within the area being read. Move start_from_line into that range, or omit it and enter directly with section_line=<line_in_preamble>`,
            [outlineHint(p.absPath)],
            rt.metricsSink,
            // 裁定 32 §3.1 第 5 项：文档已解析在手，档位照实填
            { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
          ),
          opened.notice,
          versionNotice,
        );
      } else {
        const { offset, paraLine } = paragraphStartOffset(p.source, p.lineStarts, 1, preambleEnd, args.start_from_line);
        if (offset > 0) {
          preambleOffset = offset;
          preambleNotices.push(
            paraLine > args.start_from_line
              ? // 落点行是空行（段间隔）：段首回退到其后下一段的起点（2026-10-06 台账 P2-11 措辞）
                `start_from_line=${args.start_from_line} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; lines 1-${paraLine - 1} were omitted`
              : `start_from_line=${args.start_from_line} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; lines 1-${paraLine - 1} were omitted`,
          );
        }
      }
    }
    const { payload, notices } = readPreamble(p.source, p.lineStarts, preambleEnd, preambleOffset);
    notices.unshift(...preambleNotices);
    notices.push(
      `Line ${args.section_line} is in the preamble before the first heading (frontmatter and unowned lines), not in any section. The whole preamble (lines 1-${preambleEnd}) was returned`,
    );
    const firstRoot = p.roots[0];
    return finalizeEnvelope(
      sectionEnvelope(
        p,
        {
          docVersion,
          payload,
          hints: payload.truncated
            ? [sectionOffsetHint(p.absPath, payload.line_range, payload.next_content_offset ?? 0, docVersion)]
            : [sectionHint(p.absPath, firstRoot.lineRange, 0, docVersion), searchHint(p.absPath)],
          notices,
          truncated: payload.truncated,
          cacheHit,
          continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
          parseMs,
        },
        rt.metricsSink,
      ),
      opened.notice,
      versionNotice,
    );
  }

  const located = locateSection(p, args, versionNotice !== undefined);
  if ("miss" in located) {
    return finalizeEnvelope(
      unresolvedFailure("smart_read_section", located.miss, rt.metricsSink, {
        requested: args.heading ?? String(args.section_line ?? ""),
        docVersion,
        path: p.absPath,
        // 裁定 32 §3.1 第 1 项：查无时文档往往结构完好，档位照实填（这是冷启动误判的案发场景）
        structureLevel: p.structureLevel,
        structureLevelReason: p.structureLevelReason,
      }),
      opened.notice,
      versionNotice,
    );
  }
  const { node, notices: locateNotices } = located;

  // start_from_line 中途入场（2026-10-04 P4）：行 → 段首偏移 → 当 content_offset 传入。
  // 落点只许在本节直接内容（标题行到 directEndLine）：落进子节递子节定位凭据、落出本节走 in-band 失败响应包装
  let effectiveOffset = args.content_offset;
  const startNotices: string[] = [];
  let startHints: string[] = [];
  if (args.start_from_line !== undefined) {
    const sfl = args.start_from_line;
    if (args.content_offset !== undefined) {
      startNotices.push(
        `start_from_line=${sfl} and content_offset were both provided: content_offset takes precedence; start_from_line was ignored`,
      );
    } else if (sfl < node.lineRange[0] || sfl > node.lineRange[1]) {
      return finalizeEnvelope(
        businessFailure(
          "smart_read_section",
          `start_from_line=${sfl} is outside "${echoTitle(node.title)}" (lines ${node.lineRange[0]}-${node.lineRange[1]}). It must fall within this section's direct content`,
          [sectionHint(p.absPath, node.lineRange, 0, docVersion), outlineHint(p.absPath)],
          rt.metricsSink,
          // 裁定 32 §3.1 第 4 项：文档已解析在手，档位照实填
          { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
        ),
        opened.notice,
        versionNotice,
      );
    } else if (sfl > node.meta.directEndLine) {
      // 落进某个子节：递那一节的定位凭据（找包含该行的最深子节）
      let owner = node.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
      for (;;) {
        const deeper = owner?.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
        if (!deeper) break;
        owner = deeper;
      }
      if (owner) {
        startNotices.push(
          `start_from_line=${sfl} falls in child section "${echoTitle(nodeHeading(owner))}" (lines ${owner.lineRange[0]}-${owner.lineRange[1]}), not in this section's direct content. This section was returned from its start; use the hint to read that child section directly`,
        );
        startHints = [sectionHint(p.absPath, owner.lineRange, 0, docVersion)];
      }
    } else {
      const { offset, paraLine } = paragraphStartOffset(
        p.source,
        p.lineStarts,
        node.lineRange[0],
        node.meta.directEndLine,
        sfl,
      );
      if (offset > 0) {
        effectiveOffset = offset;
        startNotices.push(
          paraLine > sfl
            ? // 落点行是空行（段间隔）：段首回退到其后下一段的起点，行号账不变（2026-10-06 台账 P2-11 措辞）
              `start_from_line=${sfl} is a blank line between paragraphs; the next paragraph starts at line ${paraLine}. Reading starts there; the section start through line ${paraLine - 1} was omitted from the beginning of the content`
            : `start_from_line=${sfl} falls within the paragraph starting at line ${paraLine}. Reading starts at that paragraph boundary; the section start through line ${paraLine - 1} was omitted from the beginning of the content`,
        );
      }
    }
  }

  const depth = args.depth ?? 0;
  const candidateContext: SectionCandidateContext = {
    p,
    node,
    docVersion,
    depth,
    effectiveOffset,
    startHints,
    locateNotices,
    startNotices,
    versionNotice,
    cacheHit,
    parseMs,
    anchorNotice: opened.notice,
    tokenizer: rt.tagTokenizer,
    wordDocFreq: p.search.wordDocFreq,
    docCount: p.search.docs.length,
  };

  // 原始 UTF-8 预算不包含 JSON 转义与响应包装。只有最终序列化超 40KB 闸时才收紧正文并重建整份 payload；
  // children 前缀不再裁，避免与 outline 的共享截短判定分叉。候选一律纯构造，最终响应只记一次遥测。
  // 2026-11-17：正文预算改双闸。整响应闸是字节口径，故回校只收紧字节上限，码元上限保持配置值不动——
  // 字节收紧只会更早触顶，码元闸始终是上界，不影响收敛。
  const contentCpCap = depth > 0 ? CONFIG.depthByteBudgetMaxCodepoints : CONFIG.sectionByteBudgetMaxCodepoints;
  let contentBudget: number = depth > 0 ? CONFIG.depthByteBudget : CONFIG.sectionByteBudget;
  const buildCandidate = (): ReturnType<typeof buildSectionCandidate> =>
    buildSectionCandidate({ maxBytes: contentBudget, maxCodepoints: contentCpCap }, candidateContext);
  let candidate = buildCandidate();
  const responseBytes = (): number => Buffer.byteLength(JSON.stringify(candidate.envelope), "utf8");
  for (let round = 0; round < 8 && responseBytes() > CONFIG.outlineWindowMaxBytes; round++) {
    if (candidate.payload.content_bytes <= 1 || contentBudget <= 1) break;
    const serializedContent = Buffer.byteLength(JSON.stringify(candidate.payload.content), "utf8");
    const excess = responseBytes() - CONFIG.outlineWindowMaxBytes;
    const allowedSerialized = Math.max(1, serializedContent - excess);
    const scaled = Math.max(1, Math.floor(candidate.payload.content_bytes * (allowedSerialized / serializedContent)));
    const nextBudget = Math.max(1, Math.min(contentBudget - 1, candidate.payload.content_bytes - 1, scaled));
    contentBudget = nextBudget;
    candidate = buildCandidate();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes && contentBudget > 1) {
    contentBudget = 1;
    candidate = buildCandidate();
  }
  if (responseBytes() > CONFIG.outlineWindowMaxBytes) {
    // 固定包装自身已耗尽其余额度时不能静默越闸，也不能丢正文后给不前进的游标；退回可诊断的业务失败。
    return finalizeEnvelope(
      businessFailure(
        "smart_read_section",
        `Fixed response overhead exhausted the ${CONFIG.outlineWindowMaxBytes}-byte response budget; no partial content was returned. Use smart_read_outline to navigate smaller units`,
        [outlineHint(p.absPath)],
        rt.metricsSink,
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      ),
      opened.notice,
      versionNotice,
    );
  }
  recordEnvelopeMetric(candidate.input, candidate.envelope, rt.metricsSink);
  return candidate.envelope;
}

// eslint-disable-next-line complexity -- 句柄本身是校验+装载+分派的长编排，查询语法校验只多加一个早退分支
export async function handleSearch(args: SearchArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  // DESIGN 20261118：先解析查询语法（纯字符串、无需文档）。MCP 侧 server 的 zod refine 已把非法语法
  // 转成 -32602；这里再判一次是给 CLI 直接调用 handleSearch 的兜底——非法语法回 in-band 失败，不崩。
  const parsedSyntax = parseQuerySyntax(args.query);
  if (!parsedSyntax.ok) {
    return businessFailure("smart_read_search", parsedSyntax.error, [], rt.metricsSink);
  }
  const regexMode = parsedSyntax.spec.mode === "regex";
  // 语法 term 模式（含 -/+/field: 等 sigil）：走 runTermSearch，本身就不跑 fuzzy 兜底。
  const syntaxTermMode = parsedSyntax.spec.mode === "terms" && parsedSyntax.spec.usedSyntax;
  const rank = args.rank ?? "bm25";
  const opened = await openTarget(args, rt, anchor, "smart_read_search");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_search");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // terms 取本层实际命中的词集（主层=切词，兜底层=扩展词）：命中行长行窗口聚焦的定位词源。
  // 语法模式 / 正则模式由 runSearch 内部按解析结果分派（默认无语法时逐字节等同现状）。
  const { hits, terms } = runSearch(p.search, args.query, args.case_sensitive === true, rank);
  // 裁定 1：固定上限不翻页——limit 只能把闸往下调，超出按 searchMaxHits 计
  const maxHits = Math.min(args.limit ?? CONFIG.searchMaxHits, CONFIG.searchMaxHits);
  // context 同款钳制（2026-09-26 审查返修）：无上限时巨型 context 会把交付单元撑过 40 KB 整响应闸
  const context = Math.min(args.context ?? 0, CONFIG.searchMaxContext);
  const format = (maxBytes: number): FormattedHits =>
    formatHits(hits, p.search, {
      maxHits,
      maxBytes,
      context,
      lineChars: CONFIG.searchHitLineChars,
      terms,
      // 词边界用可插拔分词器定界（与 tags 同一策略实例）：多片段省略切点不切词
      wordStarts: (text) => wordStarts(rt.tagTokenizer, text),
      // 区域标签归属（DESIGN 20261116）：ParsedDoc 内部字段透传，只为无章节归属的命中印 [frontmatter]/[preamble]
      frontmatterRange: p.frontmatterRange,
    });

  const build = (formatted: FormattedHits): { input: EnvelopeInput; envelope: Envelope } => {
    const empty = formatted.totalHits === 0;
    const payload = {
      query: args.query,
      // total_hits 是全文档真实命中数（裁定 1），不受双闸影响；闸只切交付，不切事实
      total_hits: formatted.totalHits,
      shown_hits: formatted.shownHits,
      truncated: formatted.truncated,
      results: formatted.text,
      // context 裁减信号（2026-10-06 台账 P2-9，产品主人拍板双通道之一：机器可读字段；
      // 另一通道是下方 notices 的人话）。字段恒定回带（口径一致、不玩"有时缺席"）。
      // requested=钳制后的请求值（每条前后各 N 行），lines=实际印出的上下文行数，trimmed=有行因预算被裁
      context_delivered: formatted.context,
    };
    const hints: string[] = [];
    if (empty) {
      hints.push(outlineHint(p.absPath));
    } else {
      // hint 恒指首个命中：文头零散行命中同样可下钻（2026-09-27 裁定①——section 直接返回该区域原文）。
      // 巨节条件发射（2026-10-04 P4）：属主节超一跳预算时 hint 直接带 start_from_line 中点入场，
      // 否则修复永不触发（小节照旧整节给）。判定用**直接内容**口径（2026-10-06 台账 P1-1）：
      // depth=0 一跳只交付直接内容，子树口径会让「短引言+巨子树」节过发射——跟 hint 走 sfl
      // 反而截头丢标题行，普通 section(line=N) 本可整节给全
      const owner = p.search.anchorable.get(hits[0].docId);
      hints.push(
        owner !== undefined && directContentExceedsOneCallBudget(p, owner)
          ? sectionStartHint(p.absPath, hits[0].line, docVersion)
          : sectionLineHint(p.absPath, hits[0].line, docVersion),
      );
      if (formatted.truncated) hints.push(searchHint(p.absPath));
    }
    const notices: string[] = [];
    // 非 UTF-8 解码公告（DESIGN 20261116 §七）：UTF-8 无此条
    if (p.encodingNotice) notices.push(p.encodingNotice);
    const delivered = hits.slice(0, formatted.shownHits);
    if (delivered.some((hit) => hit.method === "partial" || hit.method === "fuzzy")) {
      notices.push(
        "Search method: exact means the line contains every query term and supports exact existence checks; partial means only some terms matched; fuzzy means an English spelling variant matched (CJK terms do not receive fuzzy expansion)",
      );
    }
    if (regexMode && !empty) {
      notices.push(
        "Regex mode: each hit line matched the pattern (method shows `regex`); the pattern is tested against each line separately and never spans lines",
      );
    }
    if (formatted.text.includes("…")) {
      notices.push(
        "Search line presentation: an ellipsis marks omitted text; ...[+N matches]... means N additional matches were omitted from that gap. Use smart_read_section to read the complete source lines",
      );
    }
    if (
      delivered.some((hit) => {
        const anchor = p.search.anchorable.get(hit.docId);
        return anchor !== undefined && Array.from(anchor.title).length > CONFIG.outlineLineMaxChars;
      })
    ) {
      notices.push(
        `At least one search section anchor title was truncated to ${CONFIG.outlineLineMaxChars} code points with a visible suffix; the truncated title remains valid when copied back as heading`,
      );
    }
    if (empty) {
      // 措辞不许说谎（裁定 24 同款）：零词查询根本没进检索层；2026-09-27 裁定②起 CJK 词
      // 不进 fuzzy——查询里一个可扩展的词都没有时，不能声称"拼写变体兜底已试过"。
      // 2026-11-16 case_sensitive=true 时 fuzzy 兜底层被整体关闭，同样不能声称试过拼写变体。
      // 2026-11-18 正则模式零命中：不是词集/拼写问题，直接报"没有行匹配该 pattern"。
      // 2026-11-18 深审 P2-1：语法 term 模式（-/+/field:）零命中也不能说"拼写变体已试过"——
      // 该模式根本不跑 fuzzy。按 regexMode 同款分叉给如实措辞。
      const qTokens = tokenize(args.query);
      notices.push(
        regexMode
          ? "No hits: the regular expression matched no line in this document; check the pattern and flags, or browse sections through the outline"
          : syntaxTermMode
            ? "No hits: this query uses search syntax (-/+/field:), which does not run the English spelling-variant fuzzy fallback; try broader or shorter terms, or browse sections through the outline"
            : qTokens.length === 0
              ? "The query contains no searchable terms (only punctuation or whitespace): try keywords instead"
              : args.case_sensitive === true
                ? "No hits: the query is case-sensitive and the English spelling-variant fallback is disabled in this mode; try broader or shorter keywords with matching case, or browse sections through the outline"
                : qTokens.some((t) => fuzzyExpandable(t))
                  ? "No hits: try broader or shorter keywords (English spelling variants were already tried), or browse sections through the outline"
                  : "No hits: try broader or shorter keywords, or browse sections through the outline",
      );
    } else if (formatted.truncated) {
      // 2026-10-09 盲测战利品（台账「search 的 refine 建议 notice 触发条件不透明」）：原英文
      // "Refine query…" 在 26 命中/limit=5 时照样印，把「显示条数被截断」说成「该收紧查询」，
      // 提示与事实打架。改为先报命中总数事实，再按闸型给对症指引（2026-10-10 对抗审查黄项：
      // 字节闸场景「调高 limit」无效——shown < maxHits 即字节闸先停，条数闸场景 shown==maxHits）。
      notices.push(
        formatted.shownHits >= maxHits
          ? args.limit !== undefined && args.limit < CONFIG.searchMaxHits
            ? `Found ${formatted.totalHits} hits; limit=${args.limit} returned only the first ${formatted.shownHits}. Raise limit (maximum ${CONFIG.searchMaxHits}) to see more, or narrow the query`
            : `Found ${formatted.totalHits} hits; only the first ${formatted.shownHits} were returned. limit is already at its maximum (${CONFIG.searchMaxHits}); narrow the query`
          : `Found ${formatted.totalHits} hits; the 40 KB whole-response budget fit only the first ${formatted.shownHits}. Narrow the query, or read the owning sections with smart_read_section`,
      );
    }
    // P2-9 双通道之二：人话说明裁减为什么发生（整次响应 40 KB 主闸），并指路 section 精读
    if (formatted.context.trimmed) {
      notices.push(
        `Context lines requested with context=${formatted.context.requested} were trimmed by the 40 KB whole-response budget (${formatted.context.lines} context lines delivered; hit lines and anchors are preserved). Use smart_read_section for the complete surrounding context`,
      );
    }
    const input: EnvelopeInput = {
      tool: "smart_read_search",
      docVersion,
      structureLevel: p.structureLevel,
      structureLevelReason: p.structureLevelReason,
      payload,
      nextActionsHint: hints,
      notices: notices.length > 0 ? notices : undefined,
      truncated: formatted.truncated,
      cacheHit,
      path: p.absPath,
      sizeBytes: p.sizeBytes,
      parseMs,
      // 遥测维度（2026-10-06 §三-8）：命中条数与 limit/context 的**生效值**（钳制后）复用 presentation
      // 字段印出；查询词原文永不记（裁定 13"永不记文档内容"——查询词常是正文里抄出的一句），只记码位数
      presentation: `hits=${formatted.shownHits}/${formatted.totalHits} limit=${maxHits} context=${context} qchars=${Array.from(args.query).length}`,
    };
    return { input, envelope: buildEnvelope(input) };
  };

  // 与大纲同一迭代回校（裁定 22 的口径在 search 复用，裁定 2 紧凑配套②）：主闸量整次响应字节，
  // 撞闸时把响应包装其余开销从闸里预扣、按新预算重排。2026-09-26 审查返修：截断态翻转会多长
  // hint/notice（约 110 B），"第二次只会更少不会更多"被证伪——改为每轮按当前响应包装实算 reserve
  // 迭代收敛（形状最多变一次，三轮内收敛）；遥测只对最终交付的响应包装记一次。
  let budget = CONFIG.searchResponseMaxBytes;
  let formatted = format(budget);
  let built = build(formatted);
  for (let round = 0; round < 2; round++) {
    const bytes = Buffer.byteLength(JSON.stringify(built.envelope), "utf8");
    if (bytes <= CONFIG.searchResponseMaxBytes) break;
    const reserve = bytes - Buffer.byteLength(formatted.text, "utf8");
    budget = CONFIG.searchResponseMaxBytes - reserve;
    formatted = format(budget);
    built = build(formatted);
  }
  // 终局兜底（与 handleOutline 同款，2026-10-05 本地工程台账『§三』）：两轮后仍越闸就退化为只给统计不给
  // 命中文本——「首条无条件交付」（hitFormat）在预算 ≤0 时会合法越闸，出口必须有后置断言
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > CONFIG.searchResponseMaxBytes) {
    // 命中文本整体从略 ⇒ 上下文实际交付 0 行，context 字段不能照抄撒谎（P2-9）
    built = build({
      ...formatted,
      text: "",
      shownHits: 0,
      context: { ...formatted.context, lines: 0, trimmed: formatted.context.requested > 0 },
    });
    built.envelope.notices = [
      ...(built.envelope.notices ?? []),
      "Fixed response overhead exhausted the budget: only hit statistics are returned; result text omitted — narrow the query or reduce context and retry",
    ];
  }
  recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
  return finalizeEnvelope(built.envelope, opened.notice);
}
