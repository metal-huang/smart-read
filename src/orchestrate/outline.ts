/** smart_read_outline 编排与响应组装；从 router.ts 机械抽取（src 分层批 5c）。 */

import { CONFIG } from "../config.js";
import {
  buildEnvelope,
  outlineHint,
  outlineHints,
  outlineFromLineHint,
  recordEnvelopeMetric,
  searchHint,
  unfoldHint,
  type EnvelopeInput,
} from "../envelope.js";
import {
  businessFailure,
  finalizeEnvelope,
  frontmatterField,
  loadDocByPath,
  openTarget,
  pushFrontmatterHint,
} from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import { maxTreeDepth } from "../pipeline/treeNav.js";
import {
  paginateOutline,
  renderOutlineLines,
  type OutlineLimits,
  type OutlineWindow,
} from "../pipeline/outlineRender.js";
import { type Envelope, type OutlineArgs, type ParsedDoc } from "../types.js";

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
