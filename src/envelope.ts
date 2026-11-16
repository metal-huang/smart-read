/** 响应包装构造器 + next_actions_hint 生成（设计 §4.1）。 */
import { recordMetric, type MetricsSink } from "./metrics.js";
import type { Envelope, StructureLevel, ToolName } from "./types.js";

export interface EnvelopeInput {
  tool: ToolName;
  docVersion?: string;
  /** 结构化提取程度（裁定 32，原 `mode`）：失败响应照实填，见 DESIGN §3分类表 */
  structureLevel: StructureLevel;
  /** 档位成因（裁定 32，原 `modeReason`）：只在档位非 `full` 时出现 */
  structureLevelReason?: string;
  /** 业务失败原因（裁定 32 新增）：仅业务失败响应出现；成功响应恒不带 */
  error?: string;
  payload: unknown;
  nextActionsHint?: string[];
  notices?: string[];
  /** 仅供裁定 13 的度量钩子，不进响应包装 */
  truncated?: boolean;
  cacheHit?: boolean;
  /** 裁定 13 补全字段：路径、文档大小、续读游标、解析耗时、呈现形态、评分 */
  path?: string;
  sizeBytes?: number;
  /** 续读游标（遥测字段 continue_cursor）：section 是字符偏移、outline 是行号；无续读缺省 */
  continueCursor?: number;
  parseMs?: number;
  presentation?: string;
  score?: number;
}

/** 纯构造：响应包装对象本身（无副作用——撞闸回校会构造多个候选响应包装，只有最终交付的那个该被计量） */
export function buildEnvelope(input: EnvelopeInput): Envelope {
  const text = JSON.stringify(input.payload ?? null);
  const envelope: Envelope = {
    structure_level: input.structureLevel,
    // 只量 payload JSON 的 UTF-8 字节（E1 2026-10-08 起精确字节；2026-11-12 顶层字段改名 payload_bytes）。
    // 不含 structure_level、doc_version、hint、notice 等响应包装其余部分；40 KB 闸仍量整份响应。
    payload_bytes: Buffer.byteLength(text, "utf8"),
    payload: input.payload,
  };
  if (input.docVersion !== undefined) envelope.doc_version = input.docVersion;
  if (input.structureLevelReason !== undefined) envelope.structure_level_reason = input.structureLevelReason;
  if (input.error !== undefined) envelope.error = input.error;
  if (input.nextActionsHint !== undefined) envelope.next_actions_hint = input.nextActionsHint;
  if (input.notices !== undefined) envelope.notices = input.notices;
  return envelope;
}

/** 遥测记录（裁定 13 旁路）：与构造分家，由 handler 对最终交付的响应包装调一次——回校的弃用候选不得落账。
 * sink 必传（缺陷 2b，2026-10-06）：遥测归属发起请求的 Runtime 实例，缺省兜空操作会让"漏传"与"关态"不可分辨。 */
export function recordEnvelopeMetric(input: EnvelopeInput, envelope: Envelope, sink: MetricsSink): void {
  recordMetric(sink, {
    tool: input.tool,
    doc_version: envelope.doc_version,
    // 裁定 32：键mode → structure_level。失败响应按实况值记录，不再恒为降级档。
    structure_level: envelope.structure_level,
    // E1 2026-10-08：响应体计量换精确字节，原 response_tokens（折算估算）退役
    response_bytes: envelope.payload_bytes,
    truncated: input.truncated ?? false,
    cache_hit: input.cacheHit ?? false,
    path: input.path,
    size_bytes: input.sizeBytes,
    continue_cursor: input.continueCursor,
    parse_ms: input.parseMs,
    presentation: input.presentation,
    score: input.score,
  });
}

export function makeEnvelope(input: EnvelopeInput, sink: MetricsSink): Envelope {
  const envelope = buildEnvelope(input);
  recordEnvelopeMetric(input, envelope, sink);
  return envelope;
}

/** hint 串会被 Agent 当工具名直接调用（PRD §3.2），故一律用真名 + JSON 转义的值 */
const q = (v: string): string => JSON.stringify(v);

/**
 * 路径印刷安全化（2026-10-05 反斜杠静默无响应条治本；2026-10-07 台账 P2 #16 补平台闸）：
 * 响应包装本体是 JSON，Windows 反斜杠路径经客户端解码后显示为单反斜杠，Agent 照抄回新请求就是非法
 * JSON 转义（\P、\.），SDK stdio 层 parse 失败且无法回响应。Node 在 Windows 接受正斜杠，等价。
 * 反斜杠在 POSIX 是合法文件名字符——`a\b.md` 转换后会错印成 `a/b.md`（响应包装正常、路径错误的安静
 * 失败），故只在 win32 转换，POSIX 原样印。platform 形参供测试两分支，缺省取运行时平台。
 */
export const displayPath = (p: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? p.replace(/\\/g, "/") : p;

/** hint 与响应包装文案里印路径一律先过 displayPath；doc_version 等材料不含反斜杠，照旧走 q() */
const qPath = (p: string): string => q(displayPath(p));

/**
 * CAS 版本戳（2026-10-02 裁定 30）：凡指向具体文档的 section 建议调用一律印上 doc_version——
 * 回传它 = 并发校验，对不上说明文件变了或戳拿错了。旧口径"hint 不带版本戳"作废
 * （那口径让跟着引导语走的 Agent 永远学不会带戳，漂移校验形同虚设）。
 */
const stamp = (docVersion: string | undefined): string =>
  docVersion === undefined ? "" : `, doc_version=${q(docVersion)}`;

export function outlineHint(path: string): string {
  return `smart_read_outline(path=${qPath(path)})`;
}

/**
 * frontmatter 原文按需返回的补取示例（DESIGN 20261116 §三-3）：
 * 默认不交付原文、或原文超 4000 字符上限被切时，next_actions_hint 给一条能直接照抄的调用——
 * path 就是正在读的这份文档（经 displayPath 反斜杠安全化），带 frontmatter_raw=true 即要全量原文。
 */
export function frontmatterRawHint(path: string): string {
  return `To receive the frontmatter raw text, call smart_read_outline(path=${qPath(path)}, frontmatter_raw=true)`;
}

/**
 * frontmatter 原文已交付但被 4000 上限截断时的补取指引（DESIGN 20261116 §三-3）。
 * 此时再传 frontmatter_raw=true 是空操作（仍会截断），故改指按行号读文头零散行：
 * 行号落在首标题前的文头零散行（含 frontmatter 信息区）时，section 直接返回该区域整体原文。
 */
export function frontmatterTruncatedHint(path: string, docVersion?: string): string {
  return `The frontmatter raw text exceeds the 4000-character cap and was truncated at a line boundary. To read the rest, read the preamble verbatim with smart_read_section(section_line=1, path=${qPath(path)}${stamp(docVersion)}) — the frontmatter block is not a section.`;
}

/**
 * 入口定位凭据是目录那一行（裁定 24），path 必填（2026-09-28 裁定 28）：hint 里的每个值都必须让
 * 调用能直接成功——path 就是正在读的这份文档（路径经 q() JSON 转义）。
 * 2026-10-06 裁定 32 §6.1/§6.2：入参名 `line` → `section_line`；`upto` 已删（照抄会吃 -32602），
 * 故hint 只印起始行，结束行仍印在目录行尾注 {起-止} 里供导航。
 */
export function sectionHint(path: string, range: [number, number], depth = 0, docVersion?: string): string {
  return `smart_read_section(section_line=${range[0]}, depth=${depth}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** truncated 时的续读示例（PRD §3.2：截断必须含 content_offset 续读示例） */
export function sectionOffsetHint(path: string, range: [number, number], offset: number, docVersion?: string): string {
  return `smart_read_section(section_line=${range[0]}, content_offset=${offset}, path=${qPath(path)}${stamp(docVersion)})`;
}

/**
 * 大纲截断时的续读示例（PRD §3.2：大纲截断必须含续读示例）。
 * 游标就是源文件行号、从 1 数（裁定 22⑤），与下钻入口同一个坐标系，调用方不必换算。
 * doc_version 必印（2026-10-05 修）：server schema 对 outline_from_line 挂了「doc_version 必填」的
 * refine，hint 漏戳就是照抄即 -32602 的废提示——同 stamp() 注释里那条「缺一个就是废提示」。
 */
export function outlineFromLineHint(path: string, fromLine: number, docVersion?: string): string {
  return `smart_read_outline(path=${qPath(path)}, outline_from_line=${fromLine}${stamp(docVersion)})`;
}

/**
 * 折叠可逆是裁定 3 接受误折叠风险的前提，必须把展开路径显式告诉 Agent（path 必填后一并写实）。
 * 两条指示都带戳（2026-10-07 台账P2 #2）：outline_from_line 半截曾漏 doc_version，而 server schema
 * 对它挂了「doc_version 必填」的 refine——照抄构造调用必吃 -32602，与 stamp() 注释那条同款废提示。
 * 裁定 32 §6.2：不再印 upto= 参数位（已删该入参），只给起始行。
 */
export function unfoldHint(path: string, docVersion?: string): string {
  return `To expand folded deep subsections, copy the target outline row's start line: smart_read_section(section_line=<start_line>, depth=1, path=${qPath(path)}${stamp(docVersion)}) expands one level. Alternatively, continue the outline with outline_from_line=<next_window_first_start_line>${stamp(docVersion)}`;
}

export function searchHint(path: string): string {
  return `smart_read_search(query='<keywords_or_question>', path=${qPath(path)})`;
}

/**
 * 查无响应包装里的重试示例：坐标在 error 里给好了（`section_line=N`），path 一并写实。
 * 2026-10-06 裁定 32 §2.4：字段载体随mode_reason → error 迁走，提示词必须同步改指 error，
 * 否则 hint 把 Agent 指向一个不存在的字段。
 */
export function sectionRetryHint(path: string, docVersion?: string): string {
  return `smart_read_section(section_line=<copyable_coordinate_from_error>, path=${qPath(path)}${stamp(docVersion)})`;
}

/**
 * search 命中后的下钻示例（批 B 裁定 2：命中行号本身就是合法定位凭据）。
 * 行号落在哪一节就被哪一节吸收（裁定 24 证据 A），一次调用同时拿回正文与全局位置。
 */
export function sectionLineHint(path: string, line: number, docVersion?: string): string {
  return `smart_read_section(section_line=${line}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** 巨节中点入场（2026-10-04 P4）：search 命中的属主节超一跳预算时， hint 直接教 start_from_line */
export function sectionStartHint(path: string, line: number, docVersion?: string): string {
  return `smart_read_section(section_line=${line}, start_from_line=${line}, path=${qPath(path)}${stamp(docVersion)})`;
}

/** outline 首次响应的 hint 必须包含"如何下钻"的示例（PRD §3.2） */
export function outlineHints(path: string, sampleRange: [number, number], docVersion?: string): string[] {
  return [sectionHint(path, sampleRange, 0, docVersion), searchHint(path)];
}
