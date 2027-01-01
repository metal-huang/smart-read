/** smart_read_outline 编排与响应组装。 */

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
import { businessFailure, ensureDocOutline, frontmatterField, pushFrontmatterHint, withLoadedDoc } from "./docLoad.js";
import { cwdAnchor, type PathAnchor } from "../roots.js";
import { type Runtime } from "../runtime.js";
import { maxTreeDepth } from "../pipeline/treeNav.js";
import {
  paginateOutline,
  renderOutlineLines,
  type OutlineLimits,
  type OutlineWindow,
} from "../pipeline/outlineRender.js";
import { type Envelope, type OutlineArgs, type ParsedDoc, type RenderedOutline } from "../types.js";

export async function handleOutline(args: OutlineArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  return withLoadedDoc({ args, rt, anchor, tool: "smart_read_outline" }, (ctx) => {
    const { docVersion, parsed: p, cacheHit, parseMs } = ctx;

    // 带 outline_from_line 续读时校验 doc_version：戳不符时拒绝跨版本拼页，提示从首窗重取
    if (args.outline_from_line !== undefined && args.doc_version !== docVersion) {
      return businessFailure(
        "smart_read_outline",
        `The outline continuation cursor is invalid because doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document). Combining windows from different versions would tear the outline. This window was rejected — restart from the first window without outline_from_line`,
        [outlineHint(p.absPath)],
        rt.metricsSink,
        { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
      );
    }

    const { outline: rendered, addedMs } = ensureDocOutline(p, rt);
    const totalParseMs = Math.round((parseMs + addedMs) * 100) / 100;

    // 管线顺序：先按已缓存的折叠呈现序列截窗，再按整次响应字节上限回校
    const limits: OutlineLimits = { maxBytes: CONFIG.outlineWindowMaxBytes, maxLines: CONFIG.outlineWindowMaxLines };
    const firstLineChars = rt.policy.convenience.outlineFirstLineChars;
    const isFirstWindow = args.outline_from_line === undefined;
    const includeFrontmatterRaw = args.frontmatter_raw === true;
    const includeHints = args.include_hints === true;
    const build = (window: OutlineWindow, fromLine: number | undefined, envelopeOnly = false) =>
      outlineEnvelope({
        docVersion,
        p,
        rendered,
        cacheHit,
        window,
        fromLine,
        isFirstWindow,
        firstLineChars,
        parseMs: totalParseMs,
        envelopeOnly,
        frontmatterRaw: includeFrontmatterRaw,
        includeHints,
      });
    // 主闸量的是整次响应的 JSON UTF-8 字节，撞闸时迭代回校实算 reserve；遥测只记最终交付响应
    let window = paginateOutline(rendered.entries, args.outline_from_line, limits, firstLineChars);
    let built = build(window, args.outline_from_line);
    for (let round = 0; round < 2; round++) {
      const bytes = Buffer.byteLength(JSON.stringify(built.envelope), "utf8");
      if (bytes <= limits.maxBytes) break;
      const reserve = bytes - Buffer.byteLength(renderOutlineLines(window.entries, firstLineChars), "utf8");
      window = paginateOutline(
        rendered.entries,
        args.outline_from_line,
        { ...limits, maxBytes: limits.maxBytes - reserve },
        firstLineChars,
      );
      built = build(window, args.outline_from_line);
    }
    if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > limits.maxBytes) {
      built = build({ ...window, entries: [] }, undefined, true);
      built.envelope.notices = [
        ...(built.envelope.notices ?? []),
        "Fixed response overhead exhausted the budget: only the envelope and metadata are returned; outline text omitted",
      ];
    }
    recordEnvelopeMetric(built.input, built.envelope, rt.metricsSink);
    return built.envelope;
  });
}

/** 盈亏节数：读 k 节走本服务更省，超过就整读更省。空文档/无节文档钳到 1 */
function breakEvenSections(p: ParsedDoc, totalSections: number): number {
  // D 取磁盘原始字节 sizeBytes（与 file_meta.size_bytes 同源），与调用方看到的文件体积一致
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

interface ReadingGuideInput {
  p: ParsedDoc;
  totalSections: number;
  isFirstWindow: boolean;
  pagingNote: string;
  envelopeOnly: boolean;
}

/**
 * 阅读成本判据：k* = N×D / (D + N×E)（按节读与整读的盈亏平衡点）。
 * 仅在首窗且非 40KB 兜底分支输出，避免续读窗重复付固定字节成本。
 */
function readingGuide({ p, totalSections, isFirstWindow, pagingNote, envelopeOnly }: ReadingGuideInput): string {
  if (!isFirstWindow || envelopeOnly) return pagingNote.trimStart();
  if (p.structureLevel === "none")
    return `No sections were extracted from this file; reading it directly is the only option.${pagingNote}`;
  const k = breakEvenSections(p, totalSections);
  // 无标题档沿用同一套 k* 分档（单位换成 chunk），先说明目录条目是段落组而非章节
  if (p.structureLevel === "paragraphs") {
    const fact = "No heading structure; content is grouped into paragraph chunks.";
    if (k >= CONFIG.outlineSmallDocThreshold) {
      return `${fact} Locate with smart_read_search, then read the matching chunk with smart_read_section. ${costSentence(k, "chunk")}${pagingNote}`;
    }
    const lead = pagingNote
      ? "Chunks here are individually small. For bulk reading use the built-in file reader; use smart_read_section only for a specific chunk you already know by line."
      : "Too small to page through: prefer the built-in file reader; use smart_read_section only for a specific chunk you already know by line.";
    return `${fact} ${lead} ${costSentence(k, "chunk")}${pagingNote}`;
  }
  if (k >= CONFIG.outlineSmallDocThreshold) {
    return `Targeted reading only. To locate content, call smart_read_search first, then copy a chosen outline row (heading or start line) into smart_read_section. For a full read or a general gist, use the built-in file reader instead. ${costSentence(k, "section")}${pagingNote}`;
  }
  // 目录已分页时不建议“别翻页”，避免与紧随其后的续读游标矛盾
  const lead = pagingNote
    ? "Sections here are individually small. For bulk reading use the built-in file reader; use this tool only for a specific section you already know by name."
    : "Too small to page through: prefer the built-in file reader, and use this tool only for a specific section you already know by name.";
  return `${lead} ${costSentence(k, "section")}${pagingNote}`;
}

/** 大纲响应的无副作用纯构造入参（撞闸回校时会多次调用） */
interface OutlineResponseInput {
  docVersion: string;
  p: ParsedDoc;
  rendered: RenderedOutline;
  cacheHit: boolean;
  window: OutlineWindow;
  fromLine?: number;
  isFirstWindow: boolean;
  firstLineChars: number;
  parseMs?: number;
  /** 40KB 兜底分支：连目录都装不下时，成本判据同样省掉 */
  envelopeOnly?: boolean;
  /** true 时交付 frontmatter 原文（受 4000 字符上限截断），false 只给 fields */
  frontmatterRaw?: boolean;
  /** true 时附两条固定教学样例（section + search）；false（默认）不附 */
  includeHints?: boolean;
}

function outlineEnvelope({
  docVersion,
  p,
  rendered,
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
  const degraded = p.structureLevel === "paragraphs";
  const totalSections = rendered.totalEntries;
  const pagingNote = window.truncated
    ? // truncated ⇒ next_outline_from_line 必非 null（paginateOutline 的不变量）
      ` ${window.remaining_entries} outline entries remain after this window (${rendered.entries.length} in the presentation sequence; ${totalSections} sections in the document). Continue with ${outlineFromLineHint(
        p.absPath,
        window.next_outline_from_line!,
        docVersion,
      )}.`
    : "";
  const fm = frontmatterField(p, frontmatterRaw);

  const payload = {
    file_meta: {
      path: p.absPath,
      format: "markdown",
      encoding: p.encoding,
      // size_bytes 为磁盘原始字节（I/O 参考）；char_count 为编码无关的 Unicode 码点数；line_count 为总行数
      size_bytes: p.sizeBytes,
      char_count: p.charCount,
      line_count: p.lineCount,
    },
    frontmatter: fm,
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(p.roots),
      truncated: window.truncated,
      // 游标与下钻入口共用 1-based 源文件行号坐标系
      next_outline_from_line: window.next_outline_from_line,
      remaining_entries: window.remaining_entries,
      presentation: rendered.presentation,
      outline: renderOutlineLines(window.entries, firstLineChars),
    },
    // 降级或无结构模式保留文档标题线索
    doc_meta: degraded || p.structureLevel === "none" ? { title: p.title } : undefined,
    structure_quality: p.score
      ? { score: p.score.score, strategy_hint: p.score.strategy_hint, metrics: p.score.metrics }
      : undefined,
    reading_guide: readingGuide({ p, totalSections, isFirstWindow, pagingNote, envelopeOnly }),
  };

  const hints: string[] = [];
  if (window.truncated && window.next_outline_from_line !== null) {
    hints.push(outlineFromLineHint(p.absPath, window.next_outline_from_line, docVersion));
  }
  pushFrontmatterHint(hints, p.absPath, fm, docVersion);
  // 折叠场景下展开提示优先排列，确保调用方一眼看到展开路径
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint(p.absPath, docVersion));
  // 仅当 include_hints=true 时附教学样例，功能型 hint（续读、frontmatter 补取、折叠展开）无条件保留
  if (includeHints) {
    hints.push(
      ...(window.entries.length > 0
        ? outlineHints(p.absPath, window.entries[0].line_range, docVersion)
        : [searchHint(p.absPath)]),
    );
  }

  const notices: string[] = [];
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
    // 无功能 hint 且关闭教学样例时省略 next_actions_hint，不返回空数组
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
