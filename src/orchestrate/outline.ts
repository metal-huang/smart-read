/** smart_read_outline 编排与响应组装。 */

import { CONFIG } from "../config.js";
import { attachDeliveryFacts, renderMcpDiagnostics, type DeliveryFact } from "../deliveryDiagnostics.js";
import {
  buildEnvelope,
  outlineHint,
  outlineHints,
  outlineFromLineHint,
  searchHint,
  unfoldHint,
  type DeliveredEnvelope,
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
import { cpExceeds } from "../util/text/codePoints.js";

export async function handleOutline(
  args: OutlineArgs,
  rt: Runtime,
  anchor: PathAnchor = cwdAnchor,
): Promise<DeliveredEnvelope> {
  return withLoadedDoc(
    { args, rt, anchor, tool: "smart_read_outline", maxBytes: CONFIG.outlineWindowMaxBytes },
    (ctx) => {
      const { docVersion, parsed: p, cacheHit, parseMs } = ctx;

      // 带 outline_from_line 续读时校验 doc_version：戳不符时拒绝跨版本拼页，提示从首窗重取
      if (args.outline_from_line !== undefined && args.doc_version !== docVersion) {
        return businessFailure(
          "smart_read_outline",
          `The outline continuation cursor is invalid because doc_version does not match the current version (the file may have changed after you obtained the stamp, or the stamp may belong to another document). Combining windows from different versions would tear the outline. This window was rejected — restart from the first window without outline_from_line`,
          [outlineHint(p.absPath)],
          { docVersion, structureLevel: p.structureLevel, structureLevelReason: p.structureLevelReason },
        );
      }

      const { outline: rendered, addedMs } = ensureDocOutline(p, rt);
      const totalParseMs = Math.round((parseMs + addedMs) * 100) / 100;

      // 管线顺序：先按已缓存的折叠呈现序列截窗，再按含公共 notice 的整次响应字节上限回校
      const limits: OutlineLimits = { maxBytes: CONFIG.outlineWindowMaxBytes, maxLines: CONFIG.outlineWindowMaxLines };
      const firstLineChars = rt.policy.convenience.outlineFirstLineChars;
      const isFirstWindow = args.outline_from_line === undefined;
      const includeFrontmatterRaw = args.frontmatter_raw === true;
      const includeHints = args.include_hints === true;
      const build = (
        window: OutlineWindow,
        fromLine: number | undefined,
        opts: { envelopeOnly?: boolean; frontmatterRaw?: boolean; rawOmittedByBudget?: boolean } = {},
      ) =>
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
          anchorNotice: ctx.anchorNotice,
          envelopeOnly: opts.envelopeOnly ?? false,
          frontmatterRaw: opts.frontmatterRaw ?? includeFrontmatterRaw,
          rawOmittedByBudget: opts.rawOmittedByBudget ?? false,
          includeHints,
        });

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

      const fallback = (): Envelope => {
        // 整响应闸兜底：省略目录文本与原文，并把未交付窗口的续读游标回到本窗第一条
        const undelivered: OutlineWindow = {
          entries: [],
          truncated: window.entries.length > 0 || window.truncated,
          next_outline_from_line:
            window.entries.length > 0 ? window.entries[0].line_range[0] : window.next_outline_from_line,
          remaining_entries: window.remaining_entries + window.entries.length,
        };
        const degraded = build(undelivered, undefined, {
          envelopeOnly: true,
          frontmatterRaw: false,
          rawOmittedByBudget: includeFrontmatterRaw,
        });
        const notices = [
          ...(degraded.envelope.notices ?? []),
          "Fixed response overhead exhausted the budget: only the envelope and metadata are returned; outline text omitted",
        ];
        if (includeFrontmatterRaw) {
          notices.push("Requested frontmatter raw text was also omitted to keep the response bounded");
        }
        degraded.envelope.notices = notices;
        return degraded.envelope;
      };
      if (Buffer.byteLength(JSON.stringify(built.envelope), "utf8") > limits.maxBytes) {
        return { envelope: fallback(), rebuild: fallback };
      }
      return { envelope: built.envelope, rebuild: fallback };
    },
  );
}

/** 盈亏节数：读 k 节走本服务更省，超过就整读更省。空文档/无节文档钳到 1 */
function breakEvenSections(p: ParsedDoc, totalSections: number): number {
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

/** 阅读成本判据：仅在首窗且非 40KB 兜底分支输出，避免续读窗重复付固定字节成本。 */
function readingGuide({ p, totalSections, isFirstWindow, pagingNote, envelopeOnly }: ReadingGuideInput): string {
  if (!isFirstWindow || envelopeOnly) return pagingNote.trimStart();
  if (p.structureLevel === "none")
    return `No sections were extracted from this file; reading it directly is the only option.${pagingNote}`;
  const k = breakEvenSections(p, totalSections);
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
  const lead = pagingNote
    ? "Sections here are individually small. For bulk reading use the built-in file reader; use this tool only for a specific section you already know by name."
    : "Too small to page through: prefer the built-in file reader, and use this tool only for a specific section you already know by name.";
  return `${lead} ${costSentence(k, "section")}${pagingNote}`;
}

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
  anchorNotice?: string;
  envelopeOnly?: boolean;
  frontmatterRaw?: boolean;
  rawOmittedByBudget?: boolean;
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
  anchorNotice,
  envelopeOnly = false,
  frontmatterRaw = false,
  rawOmittedByBudget = false,
  includeHints = false,
}: OutlineResponseInput): { input: EnvelopeInput; envelope: Envelope } {
  const degraded = p.structureLevel === "paragraphs";
  const totalSections = rendered.totalEntries;
  const pagingNote = window.truncated
    ? ` ${window.remaining_entries} outline entries remain after this window (${rendered.entries.length} in the presentation sequence; ${totalSections} sections in the document). Continue with ${outlineFromLineHint(
        p.absPath,
        window.next_outline_from_line!,
        docVersion,
      )}.`
    : "";
  const fmBuild = frontmatterField(p, frontmatterRaw);
  const fm = fmBuild?.payload;

  const payload = {
    file_meta: {
      path: p.absPath,
      format: "markdown",
      encoding: p.encoding,
      size_bytes: p.sizeBytes,
      char_count: p.charCount,
      line_count: p.lineCount,
    },
    frontmatter: fm,
    structure: {
      total_sections: totalSections,
      max_depth: maxTreeDepth(p.roots),
      truncated: window.truncated,
      next_outline_from_line: window.next_outline_from_line,
      remaining_entries: window.remaining_entries,
      presentation: rendered.presentation,
      outline: renderOutlineLines(window.entries, firstLineChars),
    },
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
  pushFrontmatterHint(hints, { path: p.absPath, fm, docVersion, rawOmittedByBudget });
  if (rendered.presentation.folded_below_level !== null) hints.push(unfoldHint(p.absPath, docVersion));
  if (includeHints) {
    hints.push(
      ...(window.entries.length > 0
        ? outlineHints(p.absPath, window.entries[0].line_range, docVersion)
        : [searchHint(p.absPath)]),
    );
  }

  const diagnostics: DeliveryFact[] = [];
  if (
    fmBuild !== undefined &&
    (fmBuild.truncatedFields > 0 || fmBuild.omittedKeyFields > 0 || fmBuild.omittedBudgetFields > 0)
  ) {
    diagnostics.push({
      code: "outline.frontmatterFieldsTruncated",
      truncatedFields: fmBuild.truncatedFields,
      omittedChars: fmBuild.omittedChars,
      omittedKeyFields: fmBuild.omittedKeyFields,
      omittedBudgetFields: fmBuild.omittedBudgetFields,
      valueLimit: CONFIG.frontmatterFieldValueMaxChars,
      keyLimit: CONFIG.frontmatterFieldKeyMaxChars,
      bytesLimit: CONFIG.frontmatterFieldsMaxBytes,
      rawReturned: fm?.raw !== undefined,
      rawOmittedChars: fm?.raw_omitted_chars ?? 0,
      rawOmittedByBudget,
    });
  }

  const notices: string[] = [p.encodingNotice, anchorNotice].filter((n): n is string => Boolean(n));
  if (isFirstWindow) {
    notices.push(
      "Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes",
    );
    if (window.entries.some((entry) => cpExceeds(entry.title, CONFIG.outlineLineMaxChars))) {
      notices.push(
        `At least one outline title was truncated to ${CONFIG.outlineLineMaxChars} code points with a visible suffix; the truncated title remains valid when copied back as heading`,
      );
    }
  }
  notices.push(...renderMcpDiagnostics(diagnostics));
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
  return { input, envelope: attachDeliveryFacts(buildEnvelope(input), diagnostics) };
}
