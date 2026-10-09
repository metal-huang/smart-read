/**
 * 三个语义化工具的 handler（PRD §3.1、DESIGN M2.5 §11 第 0 步；AGENTS.md §2.1 禁止单工具 + action 路由）。
 *
 * 跨工具文档解析走 PRD §3.1.5 三规则：section_id 唯一性是 (文档, section_id) 二元组；
 * path 必填、恒为 path 锚定（2026-09-28 裁定 28，"会话焦点文档"机制整体退役）；
 * 版本一致性走 doc_version CAS 戳（2026-10-02 裁定 30/31：会话层退役，全面无状态）。
 * 错误策略：业务失败走 in-band 信封，不向协议层抛业务异常。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CONFIG } from "./config.js";
import {
  buildEnvelope,
  displayPath,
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
import { buildLineStarts, indexSections, sliceLines } from "./pipeline/sectionIndexer.js";
import {
  paginateOutline,
  renderOutline,
  renderOutlineLines,
  stripTruncMark,
  truncateHeading,
  type OutlineLimits,
  type OutlineWindow,
} from "./pipeline/outlineRender.js";
import { scoreStructure } from "./pipeline/structureScorer.js";
import { readPreamble, readSection } from "./pipeline/sectionReader.js";
import { buildSearchIndex, runSearch } from "./search/searchIndex.js";
import { fuzzyExpandable } from "./search/bm25.js";
import { formatHits, type FormattedHits } from "./search/hitFormat.js";
import { buildAllTags } from "./search/outlineTags.js";
import { wordStarts } from "./search/wordTokenizer.js";
import { tokenize } from "./search/tokenizer.js";
import type {
  Envelope,
  IndexedNode,
  OutlineArgs,
  ParsedDoc,
  SearchArgs,
  SectionArgs,
  StructureLevel,
  ToolName,
} from "./types.js";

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

/** 出口统一收尾：裁定 29 的锚定 notice（cwd 回退声明）是信封组装后的旁路追加 */
function withNotice(envelope: Envelope, notice: string | undefined): Envelope {
  if (!notice || envelope.notices?.includes(notice)) return envelope;
  return { ...envelope, notices: [...(envelope.notices ?? []), notice] };
}

/** 读取失败的共用文案（E2-② 2026-10-09 补指引）：两处调用点（stat 后读、缓存重读）同因同果 */
const readFailureReason = (shown: string): string =>
  `文件读取失败: ${shown}。可稍后原样重试；持续失败请检查文件权限或是否被其他进程占用`;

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
  const hintPath = opts.path ?? "<markdown 文件路径>";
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
      // 一条超长 heading 查无就能让失败信封裸奔。截断带同族可见标记（与 search query 的码位上限同族思路）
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
 * 两个调用点剩下的信封构造逐字相同，被 jscpd 判成 14 行克隆块、2026-10-09 门禁拦下；构造也收进来）
 */
const readFailure = (tool: ToolName, absPath: string, rt: Runtime): Loaded => ({
  ok: false,
  envelope: businessFailure(tool, readFailureReason(displayPath(absPath)), [outlineHint(absPath)], rt.metricsSink),
});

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
): { doc: ParsedDoc; parseMs: number } {
  const t0 = performance.now();
  const empty = source.trim().length === 0;
  const parse = parseStructure(source);
  const totalBytes = Buffer.byteLength(source, "utf8");
  const indexed = indexSections(parse);
  const structureLevel = empty ? "none" : indexed.structureLevel;
  const score = empty ? undefined : scoreStructure(parse, totalBytes);
  const lineStarts = buildLineStarts(source);
  // 批 B：search 索引与大纲 tags 同源同建（裁定 4"一次建好两边用"），随解析产物进缓存。
  // tags 候选源是按词切的 wordTf（DESIGN 20261009 裁定 T1），建索引时多跑一遍词切
  const search = buildSearchIndex(indexed.roots, source, lineStarts, tagTokenizer);
  const tags = buildAllTags(search, { maxTags: CONFIG.searchTagsMax, maxChars: CONFIG.searchTagChars }, tagTokenizer);
  const doc: ParsedDoc = {
    docVersion,
    absPath,
    docKey,
    mtimeMs,
    sizeBytes,
    title: deriveTitle(indexed.roots, absPath, structureLevel),
    structureLevel,
    structureLevelReason: empty ? "空文件，无可读内容" : indexed.structureLevelReason,
    source,
    totalBytes,
    roots: indexed.roots,
    index: indexed.index,
    lineStarts,
    score,
    frontmatter: parse.frontmatter,
    frontmatterRaw: parse.frontmatterRaw,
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
 * 多根命中 / 零命中在这里就回 in-band 失败信封；客户端不支持 roots 时退回服务端 cwd 解析，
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
    return { envelope: businessFailure(tool, resolved.reason, [outlineHint("<绝对路径>")], sink) };
  }
  return { absPath: resolved.absPath, notice: resolved.notice };
}

/** 三 handler 共用的开场：缓存清扫 → 锚定（裁定 29）；锚定失败直接给可回的失败信封 */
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

/** 出口统一收尾：锚定 notice（裁定 29 的 cwd 回退声明）旁路追加 */
function finalizeEnvelope(envelope: Envelope, anchorNotice: string | undefined): Envelope {
  return withNotice(envelope, anchorNotice);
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
    return { ok: false, envelope: businessFailure(tool, denied, [outlineHint("<markdown 文件路径>")], rt.metricsSink) };
  }
  // G1 扩展名闸门同样在 stat 之前：非 Markdown 不必碰文件系统（.env / .py / .pdf 一律 Level 2）
  const byName = detect(absPath);
  if (!byName.ok) {
    return {
      ok: false,
      envelope: businessFailure(tool, byName.reason, [outlineHint("<markdown 文件路径>")], rt.metricsSink),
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
        `文件不存在或不可访问: ${displayPath(absPath)}。请核对路径拼写（注意大小写与路径分隔符）；相对路径请改用绝对路径重试`,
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
        `文件 ${statResult.size} 字节，超过上限 ${rt.policy.maxFileSizeBytes} 字节：${displayPath(absPath)}。已拒读（不载入内存）；请拆分成小文件，或在 ${displayPath(rt.policy.configPath)} 调大 maxFileSizeBytes`,
        [outlineHint("<更小的 markdown 文件路径>")],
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
    // G1 魔数嗅探 + BOM 剥离（BOM 留着会让首行标题变成 "\uFEFF# 标题"，D 组保真与文档头识别一起破）
    const sniffed = detect(absPath, bytes);
    if (!sniffed.ok) {
      return {
        ok: false,
        envelope: businessFailure(tool, sniffed.reason, [outlineHint("<markdown 文件路径>")], rt.metricsSink),
      };
    }
    const built = buildParsedDoc(
      absPath,
      docKey,
      docVersion,
      Number(statResult.mtimeMs),
      Number(statResult.size),
      bytes.toString("utf8").replace(/^\uFEFF/, ""),
      rt.policy.convenience.outlineFirstLineEnabled,
      rt.policy.convenience.outlineFirstLineChars,
      rt.tagTokenizer,
    );
    parsed = built.doc;
    parseMs = built.parseMs;
    rt.parseCache.put(cacheKey, parsed);
  }

  return { ok: true, docVersion, parsed, cacheHit, parseMs };
}

/**
 * 文档头出口（设计 §6.1 + 裁定 19：名片与大纲在响应体里分家）。
 * 与 `file_meta`（文件的物理事实）、`structure`（大纲）平级的顶层字段，三键：
 * 挑出的单行键值 / 整段原文 / **被切掉的字符数**。封顶各记各账，互不挤占；
 * 超限不许静默切——只报"是否截断"不算可见，丢失量必须自己站在字段里。
 */
function frontmatterField(
  p: ParsedDoc,
): { fields: Record<string, unknown>; raw?: string; raw_omitted_chars: number } | undefined {
  const raw = p.frontmatterRaw;
  if (!p.frontmatter && !raw) return undefined;
  let given = raw;
  let omitted = 0;
  const limit = CONFIG.frontmatterRawCharLimit;
  if (raw && raw.length > limit) {
    const cut = raw.lastIndexOf("\n", limit);
    given = raw.slice(0, cut > 0 ? cut : limit);
    omitted = raw.length - given.length;
  }
  return {
    fields: p.frontmatter ?? {},
    ...(given && given.trim().length > 0 ? { raw: given } : {}),
    raw_omitted_chars: omitted,
  };
}

export async function handleOutline(args: OutlineArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  const opened = await openTarget(args, rt, anchor, "smart_read_outline");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_outline");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // 裁定 30 目录分页带戳：带 outline_from_line 续读时 doc_version 必填（zod 层已挡缺失），
  // 戳不符 ⇒ 跨页游标建立在旧版本上（目录跨页撕裂与正文同族）⇒ in-band 信封让它从第一页重取
  if (args.outline_from_line !== undefined && args.doc_version !== docVersion) {
    return businessFailure(
      "smart_read_outline",
      `目录续读游标作废：你带的版本戳与当前版本不符（文件在你取戳后很可能被改过，也不排除戳来自别份文档），跨页目录可能来自不同版本、拼起来就是撕裂的。已拒绝本页——从第一页重取目录（不带 outline_from_line）`,
      [outlineHint(p.absPath)],
      rt.metricsSink,
      // 裁定 32 §3.1 第 3 项：文档已解析在手，档位是已知事实，照实填
      { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
    );
  }

  // 管线顺序钉死：先按评分折叠出呈现序列（已随文档缓存），再在序列上截窗（裁定 11）
  const limits: OutlineLimits = { maxBytes: CONFIG.outlineWindowMaxBytes, maxLines: CONFIG.outlineWindowMaxLines };
  const firstLineChars = rt.policy.convenience.outlineFirstLineChars;
  const build = (window: OutlineWindow, fromLine: number | undefined) =>
    outlineEnvelope({
      docVersion,
      p,
      cacheHit,
      window,
      fromLine,
      firstLineChars,
      parseMs,
    });
  // 主闸量的是**整次响应**的字节（裁定 22），而信封其余部分（名片原文、评分、指南、hint）不随窗口变：
  // 撞闸时把这部分真实开销从字节闸里扣掉、重装一次。2026-09-26 审查返修：截断态翻转本身会多长
  // hint/续读提示（约百字节），"第二次只会更少"不成立——改为迭代回校，每轮按当前信封实算 reserve，
  // 信封形状最多变一次，三轮内收敛；遥测只对最终交付的信封记一次（弃用候选不进 metrics）。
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
  // 字节预算可 ≤0，「首条无条件交付」会合法越闸）：两轮后仍越闸就退化为只给信封不给目录文本；
  // 续读游标照留（truncated 时 pagingNote/hint 不变），fromLine 传 undefined 以免误报"越过最后一条"
  if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > limits.maxBytes) {
    built = build({ ...window, entries: [] }, undefined);
    built.envelope.notices = [
      ...(built.envelope.notices ?? []),
      "本次响应的固定开销已占满预算：只交付信封与元信息，目录文本从略",
    ];
  }
  recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
  return finalizeEnvelope(built.envelope, opened.notice);
}

/** 大纲响应的组装。撞过字节闸的响应会走多轮（handleOutline 的迭代回校），所以它必须是无副作用的纯构造 */
interface OutlineResponseInput {
  docVersion: string;
  p: ParsedDoc;
  cacheHit: boolean;
  window: OutlineWindow;
  fromLine?: number;
  firstLineChars: number;
  parseMs?: number;
}

function outlineEnvelope({
  docVersion,
  p,
  cacheHit,
  window,
  fromLine,
  firstLineChars,
  parseMs,
}: OutlineResponseInput): { input: EnvelopeInput; envelope: Envelope } {
  const rendered = p.outline;
  const degraded = p.structureLevel === "paragraphs";
  const totalSections = rendered.totalEntries;
  const totalBytes = p.totalBytes;
  const pagingNote = window.truncated
    ? // truncated ⇒ next_outline_from_line 必非 null（paginateOutline 的不变量），原 `?? 1` 是死分支
      `本窗之后还差 ${window.remaining_entries} 条目录（呈现序列共 ${rendered.entries.length} 条、全文 ${totalSections} 节），续读用 ${outlineFromLineHint(
        p.absPath,
        window.next_outline_from_line!,
        docVersion,
      )}。`
    : "";

  const payload = {
    file_meta: {
      path: p.absPath,
      format: "markdown",
      // E1 2026-10-08：原 total_tokens_estimate 删除——字节口径下它就是 size_bytes（同一把尺），
      // 保留即重复字段。全文规模看 size_bytes（stat 的真实字节数）。
      size_bytes: p.sizeBytes,
    },
    // 裁定 19：名片与文件物理事实分家——它不是"文件的属性"，是"文档在讲什么"的免费线索
    frontmatter: frontmatterField(p),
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
    reading_guide: degraded
      ? `本文档未检测到标题结构，已按段落分组（${totalSections} 组）。建议使用 smart_read_section 逐 chunk 阅读，或使用 smart_read_search 定位内容。${pagingNote}`
      : `本文档共 ${totalSections} 个章节、全文 ${Math.round(totalBytes / 1024)} KB。建议使用 smart_read_section + depth 参数渐进读取；若需定位特定内容，使用 smart_read_search。${pagingNote}`,
  };

  const hints: string[] = [];
  if (window.truncated && window.next_outline_from_line !== null) {
    hints.push(outlineFromLineHint(p.absPath, window.next_outline_from_line, docVersion));
  }
  // 折叠场景下展开提示排最前（2026-10-09 盲测：排在后面时 Agent 无感，把它当"自己知道的套路"）——
  // 这是该场景里最反直觉、最需要心理占有率的一条
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint(p.absPath, docVersion));
  hints.push(
    ...(window.entries.length > 0
      ? outlineHints(p.absPath, window.entries[0].line_range, docVersion)
      : [searchHint(p.absPath)]),
  );

  const notices: string[] = [];
  if (fromLine !== undefined && rendered.entries.length > 0 && window.entries.length === 0) {
    const lastLine = rendered.entries[rendered.entries.length - 1].line_range[0];
    notices.push(`outline_from_line=${fromLine} 越过目录最后一条（起于第 ${lastLine} 行），本次无内容`);
  }
  if (p.structureLevel === "none" && p.structureLevelReason) notices.push(p.structureLevelReason);
  const input: EnvelopeInput = {
    tool: "smart_read_outline",
    docVersion,
    structureLevel: p.structureLevel,
    structureLevelReason: p.structureLevelReason,
    payload,
    nextActionsHint: hints,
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
 */
const echoTitle = (text: string): string => truncateHeading(text, CONFIG.sectionMetaTitleChars);

const headingLabel = (node: IndexedNode): string => `《${echoTitle(nodeHeading(node))}》第 ${node.lineRange[0]} 行`;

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
    .join(" 或 ");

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

const byLineAsc = (nodes: IndexedNode[]): IndexedNode[] => [...nodes].sort((a, b) => a.lineRange[0] - b.lineRange[0]);

/** 按标题定位（裁定 24 的主路径；裁定 27 加第四级——三级全落空后剥自印尾注再完整跑一遍） */
function resolveByHeading(
  p: ParsedDoc,
  nodes: IndexedNode[],
  args: SectionArgs,
): { node?: IndexedNode; miss?: string } {
  const want = headingForms(args.heading!);
  if (want.stripped === "")
    return { miss: "heading 是空串：抄目录那一行的标题文本（不带井号也行），或改用 section_line=<起始行>" };
  let effective = want;
  let picked = disambiguate(matchByHeading(nodes, effective), args.section_line);
  if (picked.length === 0) {
    // 裁定 27 第四级：先原样对、全落空才剥了重对——真标题恰好撞尾注格式（如 `配置 {5-20 2 332}`）时
    // 原样优先命中它自己，不会被误剥。剥尾只剥我们自印的格式，普通超长文字不受影响（"只进候选"底线不动）
    const bare = stripPrintedTail(args.heading!);
    if (bare !== null) {
      const reWant = headingForms(bare);
      if (reWant.stripped !== "") {
        const rePicked = disambiguate(matchByHeading(nodes, reWant), args.section_line);
        if (rePicked.length > 0) {
          effective = reWant;
          picked = rePicked;
        }
      }
    }
  }
  if (picked.length === 0) {
    const near = headingCandidates(nodes, want);
    return {
      miss: `《${echoTitle(want.stripped)}》在 ${displayPath(p.absPath)} 的目录里没有匹配的节。${
        near.length > 0 ? `相近的候选：${byLineAsc(near).map(headingLabel).join("、")}。` : ""
      }目录头部几条可抄的坐标：${copyableRanges(byLineAsc(nodes), 3)}。要么照抄其中一行，要么重取目录`,
    };
  }
  if (picked.length > 1) {
    // 候选按行号升序：`p.index` 是自底向上装配的，不排会输出"第 5 行、第 1 行"这种倒挂清单
    const listed = byLineAsc(picked);
    return {
      miss: `《${echoTitle(effective.stripped)}》在 ${displayPath(p.absPath)} 里命中 ${listed.length} 个候选节：${listed
        .slice(0, CONFIG.headingCandidateMax)
        .map(headingLabel)
        .join("、")}。把目录那一行的起始行号一起带上（section_line=…）来消歧，不替调用方猜一节出来`,
    };
  }
  return { node: picked[0] };
}

/** 按行号定位（无第二把手可对账） */
function resolveByLine(p: ParsedDoc, nodes: IndexedNode[], line: number): { node?: IndexedNode; miss?: string } {
  const node = sectionAtLine(p.roots, line);
  if (node) return { node };
  // 节与节之间没有缝，落空只可能是首标题前的空白、超出全文，或降级文档的段组缝隙。
  // 三种都报"最近一节的完整区间"才叫可抄——只报起始行会指向一个并不存在的入口
  const near = nearestNode(nodes, line);
  return {
    miss: near
      ? `第 ${line} 行不落在 ${displayPath(p.absPath)} 任何章节的行号范围内（全文 ${p.lineStarts.length} 行）。最近的一节是《${echoTitle(nodeHeading(near))}》，可抄坐标 section_line=${near.lineRange[0]}（该节范围 ${near.lineRange[0]}-${near.lineRange[1]} 行）——照抄它，或重取目录`
      : `第 ${line} 行读不到内容：${displayPath(p.absPath)} 没有任何可定位的章节（全文 ${p.lineStarts.length} 行），请重取目录`,
  };
}

/**
 * 定位一节（裁定 24）。标题优先、行号当校验：文件改动后标题比行号稳，而漂移恰恰是要报的东西。
 * 三态里的"坐标对不上"不拒读——把新坐标写进 notices，要不要重取整份大纲由调用方判断。
 *
 * 2026-10-06 裁定 32 §7改判裁定 30 的三分叉：**戳不符不再软照读**，由调用方在上游拦掉并回失败信封，
 * 走到这里时戳必然一致，故措辞只剩"文件版本没变"这一支（有戳为凭，那句话是真话）。
 */
function locateSection(p: ParsedDoc, args: SectionArgs): Located {
  const notices: string[] = [];
  const nodes = Array.from(p.index.values());

  // 两个把手都缺的情形在协议层已被 zod refine 拦成 -32602（server.ts section schema），
  // 2026-10-06 裁定 32 §6.4 判为死代码删除：这里的 `!` 只为类型收窄，不是可达分支。
  const resolved =
    args.heading !== undefined ? resolveByHeading(p, nodes, args) : resolveByLine(p, nodes, args.section_line!);
  if (resolved.miss !== undefined) return { miss: resolved.miss };
  const node = resolved.node!;

  const [start, end] = node.lineRange;
  const wrong: string[] = [];
  if (args.section_line !== undefined && (args.section_line < start || args.section_line > end))
    wrong.push(`第 ${args.section_line} 行`);
  else if (args.heading !== undefined && args.section_line !== undefined && args.section_line !== start)
    wrong.push(`第 ${args.section_line} 行`);
  if (wrong.length > 0) {
    // 戳与当前一致才有资格说"文件版本没变"（裁定 32 §7.2：此刻它是真话）；不许无凭据下版本断言
    notices.push(
      `你给的坐标（${wrong.join("、")}）与这一节当前的坐标不符（文件版本没变——你带的版本戳与当前一致）：《${echoTitle(nodeHeading(node))}》的行号范围是 ${start}-${end}，已照读`,
    );
  }
  return { node, notices };
}

/** section 两个出口（散行区 / 正常节）共用的信封骨架：两路的差异只在 payload/hints/notices/continueCursor */
function sectionEnvelope(
  p: ParsedDoc,
  opts: {
    docVersion: string;
    payload: unknown;
    hints: string[];
    notices: string[];
    truncated: boolean;
    cacheHit: boolean;
    continueCursor?: number;
    parseMs?: number;
  },
  sink: MetricsSink,
): Envelope {
  return makeEnvelope(
    {
      tool: "smart_read_section",
      docVersion: opts.docVersion,
      structureLevel: p.structureLevel,
      structureLevelReason: p.structureLevelReason,
      payload: opts.payload,
      nextActionsHint: opts.hints,
      notices: opts.notices.length > 0 ? opts.notices : undefined,
      truncated: opts.truncated,
      cacheHit: opts.cacheHit,
      path: p.absPath,
      sizeBytes: p.sizeBytes,
      continueCursor: opts.continueCursor,
      parseMs: opts.parseMs,
    },
    sink,
  );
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

  // 2026-10-06 裁定 32 §7（改判裁定 30 的三分叉）：doc_version 与当前版本不符时**一律回业务失败响应**，
  // 无论带的是定位凭据还是任何游标参数。软照读机制整体删除（§7.2）——
  // 旧口径让 Agent 拿着过期目录读新文件还只收一条 notice，白烧一轮且内容可能错。
  // 不归因措辞保留："文件改了"与"戳来自别份文档"服务端分不出来，两种可能都摆给调用方。
  if (args.doc_version !== docVersion) {
    return businessFailure(
      "smart_read_section",
      `版本戳与当前版本不符（文件在你取戳后很可能被改过，也不排除戳来自别份文档），本次调用已拒绝：拿旧版本的坐标或续读游标去切当前版本，读到的内容可能对不上。请重取目录拿到当前版本的 doc_version 后重试`,
      [outlineHint(p.absPath)],
      rt.metricsSink,
      // 裁定 32 §3.1：当前版本已解析在手，档位照实填（不归因于失败这件事本身）
      { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
    );
  }

  // 散行区读取（2026-09-27 裁定①）：行号落在首标题之前（frontmatter 名片与无属主行）时直接返回
  // 该区域原文——它不是章节（无 id/路径/面包屑），但 search 印出的行号必须是有效把手，不许吃查无信封。
  // 只在"纯按行号定位"时进入：带了 heading 就由标题定位，section_line 退回顾有的校验角色。
  const preambleEnd = (p.roots[0]?.lineRange[0] ?? 1) - 1;
  if (
    args.heading === undefined &&
    args.section_line !== undefined &&
    args.section_line >= 1 &&
    args.section_line <= preambleEnd
  ) {
    // start_from_line 同穿线（P4）：落点只许在散行区行内；与 content_offset 同给时 offset 胜
    let preambleOffset = args.content_offset;
    const preambleNotices: string[] = [];
    if (args.start_from_line !== undefined) {
      if (args.content_offset !== undefined) {
        preambleNotices.push(
          `start_from_line=${args.start_from_line} 与 content_offset 同给：以 content_offset 为准，start_from_line 未生效`,
        );
      } else if (args.start_from_line > preambleEnd) {
        return businessFailure(
          "smart_read_section",
          `start_from_line=${args.start_from_line} 落出了散行区（第 1-${preambleEnd} 行）——它只接受落在所读区域内的行号。请把 start_from_line 改到该区间内，或去掉它、直接用 section_line=区内行号入场`,
          [outlineHint(p.absPath)],
          rt.metricsSink,
          // 裁定 32 §3.1 第 5 项：文档已解析在手，档位照实填
          { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
        );
      } else {
        const { offset, paraLine } = paragraphStartOffset(p.source, p.lineStarts, 1, preambleEnd, args.start_from_line);
        if (offset > 0) {
          preambleOffset = offset;
          preambleNotices.push(
            paraLine > args.start_from_line
              ? // 落点行是空行（段间隔）：段首回退到其后下一段的起点（2026-10-06 台账 P2-11 措辞）
                `start_from_line=${args.start_from_line} 是空行（段间隔），其后第 ${paraLine} 行起才是下一段：从该段起点给，第 1-${paraLine - 1} 行未交付`
              : `start_from_line=${args.start_from_line} 落在第 ${paraLine} 行起的一段：从该段起点给，第 1-${paraLine - 1} 行未交付`,
          );
        }
      }
    }
    const { payload, notices } = readPreamble(p.source, p.lineStarts, preambleEnd, preambleOffset);
    notices.unshift(...preambleNotices);
    notices.push(
      `第 ${args.section_line} 行落在首标题前的散行区（frontmatter 名片与无属主行），不属于任何章节——已返回该区域整体（第 1-${preambleEnd} 行）`,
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
    );
  }

  const located = locateSection(p, args);
  if ("miss" in located) {
    return unresolvedFailure("smart_read_section", located.miss, rt.metricsSink, {
      requested: args.heading ?? String(args.section_line ?? ""),
      docVersion,
      path: p.absPath,
      // 裁定 32 §3.1 第 1 项：查无时文档往往结构完好，档位照实填（这是冷启动误判的案发场景）
      structureLevel: p.structureLevel,
      structureLevelReason: p.structureLevelReason,
    });
  }
  const { node, notices: locateNotices } = located;

  // start_from_line 中途入场（2026-10-04 P4）：行 → 段首偏移 → 当 content_offset 传入。
  // 落点只许在本节直接内容（标题行到 directEndLine）：落进子节递子节把手、落出本节走 in-band 失败信封
  let effectiveOffset = args.content_offset;
  const startNotices: string[] = [];
  let startHints: string[] = [];
  if (args.start_from_line !== undefined) {
    const sfl = args.start_from_line;
    if (args.content_offset !== undefined) {
      startNotices.push(
        `start_from_line=${sfl} 与 content_offset 同给：以 content_offset 为准，start_from_line 未生效`,
      );
    } else if (sfl < node.lineRange[0] || sfl > node.lineRange[1]) {
      return businessFailure(
        "smart_read_section",
        `start_from_line=${sfl} 落出了《${echoTitle(node.title)}》的范围（第 ${node.lineRange[0]}-${node.lineRange[1]} 行）——它只接受落在本节直接内容内的行号`,
        [sectionHint(p.absPath, node.lineRange, 0, docVersion), outlineHint(p.absPath)],
        rt.metricsSink,
        // 裁定 32 §3.1 第 4 项：文档已解析在手，档位照实填
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      );
    } else if (sfl > node.meta.directEndLine) {
      // 落进某个子节：递那一节的把手（找包含该行的最深子节）
      let owner = node.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
      for (;;) {
        const deeper = owner?.children.find((c) => sfl >= c.lineRange[0] && sfl <= c.lineRange[1]);
        if (!deeper) break;
        owner = deeper;
      }
      if (owner) {
        startNotices.push(
          `start_from_line=${sfl} 落在子节《${echoTitle(nodeHeading(owner))}》（第 ${owner.lineRange[0]}-${owner.lineRange[1]} 行）而非本节直接内容——已从头给本节；要直读那一节用 hint`,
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
              `start_from_line=${sfl} 是空行（段间隔），其后第 ${paraLine} 行起才是下一段：从该段起点给，节首至第 ${paraLine - 1} 行未交付（截的是头侧）`
            : `start_from_line=${sfl} 落在第 ${paraLine} 行起的一段：从该段起点给，节首至第 ${paraLine - 1} 行未交付（截的是头侧）`,
        );
      }
    }
  }

  const depth = args.depth ?? 0;
  const { payload, notices } = readSection(node, p.index, p.source, p.lineStarts, depth, effectiveOffset);

  let hints: string[];
  if (payload.truncated && payload.next_content_offset !== null) {
    hints = [
      sectionOffsetHint(p.absPath, node.lineRange, payload.next_content_offset, docVersion),
      // 台账 P2-10（2026-10-06）：sfl 落进子节且本节同时被截断时，notice 说「要直读那一节用 hint」，
      // 子节把手不能因续读 hint 优先而指空
      ...startHints,
      searchHint(p.absPath),
    ];
  } else if (startHints.length > 0) {
    hints = [...startHints, searchHint(p.absPath)];
  } else if (node.children.length > 0) {
    // 容器节的两种合法走法并列给全（台账 20261009「容器节hint双轨」）：①第一个子节=往下展开
    // （严格先根后继）；②nextAfterSubtree=跳过子树顺序读（兄弟后继）。两条行号都由服务端算好，
    // 调用方抄即用、不必自己遍历标题树；语义区别在 section 工具描述里说明。已是全文最后一节时只有①。
    const nxt = nextAfterSubtree(p.roots, node);
    hints = [
      sectionHint(p.absPath, node.children[0].lineRange, 0, docVersion),
      ...(nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : []),
      searchHint(p.absPath),
    ];
  } else {
    // 裁定 25：读完叶子节的下一步是文档顺序上的下一节（前序扁平序列的下一个节点）；
    // 已是全文最后一节时回退 search——原来一律指 status，而 status 给不出"接下来读哪"
    const nxt = nextInDocOrder(p.roots, node);
    hints = nxt ? [sectionHint(p.absPath, nxt.lineRange, 0, docVersion)] : [searchHint(p.absPath)];
  }

  // 漂移不拒读（裁定 24）：正文照给，偏移与新坐标写在 notices 里，重不重取大纲由调用方判
  const allNotices = [...locateNotices, ...startNotices, ...notices];
  return finalizeEnvelope(
    sectionEnvelope(
      p,
      {
        docVersion,
        payload,
        hints,
        notices: allNotices,
        truncated: payload.truncated,
        cacheHit,
        continueCursor: payload.truncated ? (payload.next_content_offset ?? undefined) : undefined,
        parseMs,
      },
      rt.metricsSink,
    ),
    opened.notice,
  );
}

export async function handleSearch(args: SearchArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  const opened = await openTarget(args, rt, anchor, "smart_read_search");
  if (!opened.ok) return opened.envelope;
  const loaded = await loadDocByPath(rt, opened.absPath, "smart_read_search");
  if (!loaded.ok) return loaded.envelope;
  const { docVersion, parsed: p, cacheHit, parseMs } = loaded;

  // terms 取本层实际命中的词集（主层=切词，兜底层=扩展词）：命中行长行窗口聚焦的定位词源
  const { hits, terms } = runSearch(p.search, args.query);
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
      // hint 恒指首个命中：散行区命中同样可下钻（2026-09-27 裁定①——section 直接返回该区域原文）。
      // 巨节条件发射（2026-10-04 P4）：属主节超一跳预算时 hint 直接带 start_from_line 中点入场，
      // 否则修复永不触发（小节照旧整节给）。判定用**直接内容**口径（2026-10-06 台账 P1-1）：
      // depth=0 一跳只交付直接内容，子树口径会让「短引言+巨子树」节过发射——跟 hint 走 sfl
      // 反而截头丢标题行，普通 section(line=N) 本可整节给全
      const owner = p.search.anchorable.get(hits[0].docId);
      hints.push(
        owner !== undefined && owner.meta.directBytes > CONFIG.sectionByteBudget
          ? sectionStartHint(p.absPath, hits[0].line, docVersion)
          : sectionLineHint(p.absPath, hits[0].line, docVersion),
      );
      if (formatted.truncated) hints.push(searchHint(p.absPath));
    }
    const notices: string[] = [];
    if (empty) {
      // 措辞不许说谎（裁定 24 同款）：零词查询根本没进检索层；2026-09-27 裁定②起 CJK 词
      // 不进 fuzzy——查询里一个可扩展的词都没有时，不能声称"拼写变体兜底已试过"
      const qTokens = tokenize(args.query);
      notices.push(
        qTokens.length === 0
          ? "查询里没有可检索的词（纯标点或空白）：换成关键词再试"
          : qTokens.some((t) => fuzzyExpandable(t))
            ? "没有命中：试试更宽泛或更短的关键词（拼写变体兜底已自动试过），或换大纲逐节浏览"
            : "没有命中：试试更宽泛或更短的关键词，或换大纲逐节浏览",
      );
    } else if (formatted.truncated) {
      // 2026-10-09 盲测战利品（台账「search 的 refine 建议 notice 触发条件不透明」）：原英文
      // "Refine query…" 在 26 命中/limit=5 时照样印，把「显示条数被截断」说成「该收紧查询」，
      // 提示与事实打架。改为先报命中总数事实，再按闸型给对症指引（2026-10-10 对抗审查黄项：
      // 字节闸场景「调高 limit」无效——shown < maxHits 即字节闸先停，条数闸场景 shown==maxHits）。
      notices.push(
        formatted.shownHits >= maxHits
          ? args.limit !== undefined && args.limit < CONFIG.searchMaxHits
            ? `命中 ${formatted.totalHits} 条，本次按 limit=${args.limit} 只显示前 ${formatted.shownHits} 条——要看更多调高 limit（上限 ${CONFIG.searchMaxHits}），或收紧查询缩小范围`
            : `命中 ${formatted.totalHits} 条，只显示前 ${formatted.shownHits} 条——limit 已到上限 ${CONFIG.searchMaxHits}，收紧查询缩小范围`
          : `命中 ${formatted.totalHits} 条，整次响应 40 KB 预算只装下前 ${formatted.shownHits} 条——收紧查询缩小范围，或用 smart_read_section 精读命中所在节`,
      );
    }
    // P2-9 双通道之二：人话说明裁减为什么发生（整次响应 40 KB 主闸），并指路 section 精读
    if (formatted.context.trimmed) {
      notices.push(
        `context=${formatted.context.requested} 的上下文行被整次响应 40 KB 预算裁减（实际交付 ${formatted.context.lines} 行语境，命中行与锚点必保）——要看完整语境用 smart_read_section 精读命中行所在节`,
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
  // 撞闸时把信封其余开销从闸里预扣、按新预算重排。2026-09-26 审查返修：截断态翻转会多长
  // hint/notice（约 110 B），"第二次只会更少不会更多"被证伪——改为每轮按当前信封实算 reserve
  // 迭代收敛（形状最多变一次，三轮内收敛）；遥测只对最终交付的信封记一次。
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
      "本次响应的固定开销已占满预算：只交付命中统计，命中文本从略——请收窄查询或减小 context 重试",
    ];
  }
  recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
  return finalizeEnvelope(built.envelope, opened.notice);
}
