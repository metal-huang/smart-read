/**
 * 响应预算双重闸（2026-11-17 DESIGN / IMPL）：内容预算改「字节 + 码元，先撞先停」。
 *
 * 钉住四条产品级判据：
 * 1. 中文长节 depth=0 单次交付汉字数从约 2000 提到接近 6000（受段落边界与信封影响，实测约 5977）；
 * 2. 英文长节 depth=0 交付字符数基本不变（约 6000，码元闸=旧字节值）；
 * 3. 「字节先撞」（多字节内容够多、码元未到顶）与「码元先撞」（ASCII 码元到顶、字节远未到顶）两条路径都真实存在；
 * 4. 整响应 40KB 仍是硬闸：depth>=1 的 48000 字节预算被 40KB 截住，只交付约 13000 汉字后走截断 + 续读；
 * 5. 中英文各一组 content_offset 续读拼回原文全等，不重不漏。
 *
 * 直接调 router 的 handleOutline/handleSection（非 MCP 往返），与 sectionReader 单测同款；
 * 整响应字节按 JSON.stringify(envelope) 的 UTF-8 长度算，与生产 40KB 闸同尺。
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runtime } from "../../src/runtime.js";
import { handleOutline, handleSection } from "../../src/router.js";
import { CONFIG } from "../../src/config.js";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { buildLineStarts, indexSections } from "../../src/pipeline/sectionIndexer.js";
import { sliceLines } from "../../src/util/text/sliceLines.js";
import type { Envelope } from "../../src/types.js";

const TMP = fileURLToPath(new URL("../.tmp/dual-gate-budget/", import.meta.url));
const ZH_DOC = join(TMP, "zh.md");
const EN_DOC = join(TMP, "en.md");
const EMOJI_DOC = join(TMP, "emoji.md");
const DEEP_DOC = join(TMP, "deep.md");

const zhPara = (i: number): string => `这是第${i}段用于测试双闸的中文正文内容，包含足够多的汉字来把篇幅撑大一些。`;
const enPara = (i: number): string =>
  `This is paragraph number ${i} used to test the dual gate with enough English words to fill the budget.`;

let rt: Runtime;

interface SectionResult {
  envelope: Envelope;
  payload: {
    content: string;
    content_bytes: number;
    truncated: boolean;
    next_content_offset: number | null;
  };
  responseBytes: number;
}

async function readSection(path: string, opts: { depth?: number; offset?: number } = {}): Promise<SectionResult> {
  const ov = await handleOutline({ path }, rt);
  const envelope = await handleSection(
    {
      path,
      section_line: 1,
      doc_version: ov.doc_version!,
      depth: opts.depth ?? 0,
      ...(opts.offset !== undefined ? { content_offset: opts.offset } : {}),
    },
    rt,
  );
  return {
    envelope,
    payload: envelope.payload as SectionResult["payload"],
    responseBytes: Buffer.byteLength(JSON.stringify(envelope), "utf8"),
  };
}

/** 节完整原文（direct content 切片），用于续读拼回的对账基准 */
function fullDirectContent(path: string): string {
  const source = readFileSync(path, "utf8");
  const parsed = parseStructure(source);
  const { roots } = indexSections(parsed);
  const lineStarts = buildLineStarts(source);
  const node = roots[0];
  return sliceLines(source, lineStarts, node.lineRange[0], node.meta.directEndLine);
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  writeFileSync(ZH_DOC, `# 中文节\n\n${Array.from({ length: 400 }, (_, i) => zhPara(i)).join("\n\n")}\n`, "utf8");
  writeFileSync(EN_DOC, `# English\n\n${Array.from({ length: 400 }, (_, i) => enPara(i)).join("\n\n")}\n`, "utf8");
  // 多字节（emoji 4 字节/码元）：码元闸 6000 未到顶、字节闸 18000 先到顶 ⇒ 「字节先撞」路径
  writeFileSync(EMOJI_DOC, `# Emoji\n\n${Array.from({ length: 300 }, () => "🚀".repeat(20)).join("\n\n")}\n`, "utf8");
  // depth>=1：直接内容 + 子节都很大，展开总量远超 40KB ⇒ 40KB 整响应闸先截住（48000 字节预算兑现不了全额）
  writeFileSync(
    DEEP_DOC,
    `# 根\n\n${Array.from({ length: 150 }, () => "中".repeat(200)).join("\n\n")}\n\n## 子\n\n${Array.from(
      { length: 150 },
      () => "文".repeat(200),
    ).join("\n\n")}\n`,
    "utf8",
  );
  rt = new Runtime({ configPath: join(TMP, "absent-config.json") });
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("内容预算双闸：中英文单次交付量", () => {
  it("中文长节 depth=0：单次交付接近 6000 汉字（相对于旧单字节闸的约 2000 提升 3 倍）", async () => {
    const r = await readSection(ZH_DOC);
    const cps = Array.from(r.payload.content).length;
    expect(r.payload.truncated).toBe(true);
    // 旧字节闸 6000 ⇒ 中文约 2000 字；新码元闸 6000 ⇒ 实测约 5977 字
    expect(cps).toBeGreaterThanOrEqual(5_500);
    expect(cps).toBeLessThanOrEqual(CONFIG.sectionByteBudgetMaxCodepoints);
    expect(r.payload.content_bytes).toBeLessThanOrEqual(CONFIG.sectionByteBudget);
    expect(r.responseBytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
  });

  it("英文长节 depth=0：交付字符数基本不变（约 6000，码元闸=旧字节值）", async () => {
    const r = await readSection(EN_DOC);
    const cps = Array.from(r.payload.content).length;
    expect(r.payload.truncated).toBe(true);
    expect(cps).toBeGreaterThanOrEqual(5_500);
    expect(cps).toBeLessThanOrEqual(CONFIG.sectionByteBudgetMaxCodepoints);
    expect(r.payload.content_bytes).toBeLessThanOrEqual(CONFIG.sectionByteBudget);
  });
});

describe("双闸两条先撞路径（产品级）", () => {
  it("字节先撞：多字节内容码元未到顶、UTF-8 字节先触 18000", async () => {
    const r = await readSection(EMOJI_DOC);
    const cps = Array.from(r.payload.content).length;
    expect(r.payload.truncated).toBe(true);
    // 码元未到码元闸，但字节已贴近字节闸 ⇒ 由字节闸截住
    expect(cps).toBeLessThan(CONFIG.sectionByteBudgetMaxCodepoints);
    expect(cps).toBeGreaterThan(3_000);
    expect(r.payload.content_bytes).toBeLessThanOrEqual(CONFIG.sectionByteBudget);
    expect(r.payload.content_bytes).toBeGreaterThan(CONFIG.sectionByteBudget * 0.9);
  });

  it("码元先撞：纯 ASCII 内容码元先触 6000、字节远未到 18000", async () => {
    const r = await readSection(EN_DOC);
    const cps = Array.from(r.payload.content).length;
    expect(r.payload.truncated).toBe(true);
    expect(cps).toBeGreaterThan(CONFIG.sectionByteBudgetMaxCodepoints * 0.9);
    expect(cps).toBeLessThanOrEqual(CONFIG.sectionByteBudgetMaxCodepoints);
    // ASCII 1 字节/字符：码元闸 6000 到顶时字节只有约 6000，离 18000 很远 ⇒ 由码元闸截住
    expect(r.payload.content_bytes).toBeLessThan(CONFIG.sectionByteBudget * 0.5);
  });
});

describe("content_offset 续读拼回原文全等（不重不漏）", () => {
  for (const [name, path] of [
    ["中文", ZH_DOC],
    ["英文", EN_DOC],
  ] as const) {
    it(`${name}长节：循环 content_offset 至 EOF，拼接结果与节完整原文逐字全等`, async () => {
      const expected = fullDirectContent(path);
      let offset: number | undefined = undefined;
      let assembled = "";
      let hops = 0;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- 下一页 offset 依赖上一页回带，必须串行回放
        const r = await readSection(path, offset === undefined ? {} : { offset });
        assembled += r.payload.content;
        if (!r.payload.truncated) break;
        expect(r.payload.next_content_offset).not.toBeNull();
        expect(r.payload.next_content_offset!).toBeGreaterThan(offset ?? -1);
        offset = r.payload.next_content_offset!;
        if (++hops > 50) throw new Error("续读未收敛");
      }
      expect(assembled).toBe(expected);
      expect(hops).toBeGreaterThan(0); // 确实是多跳拼出来的，不是一次给完
    });
  }
});

describe("整响应 40KB 硬闸（回归）", () => {
  it("depth=1 的 48000 字节预算被 40KB 截住：响应 ≤40960，只交付约 13000 汉字后走截断", async () => {
    const r = await readSection(DEEP_DOC, { depth: 1 });
    // 整次响应硬顶 40KB（与 outline/search 同一把尺）
    expect(r.responseBytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
    // 实际确实被 40KB 咬到（离死线不远），而不是被 48000 深度预算放行
    expect(r.responseBytes).toBeGreaterThan(CONFIG.outlineWindowMaxBytes * 0.9);
    expect(r.payload.truncated).toBe(true);
    expect(r.payload.next_content_offset).not.toBeNull();
    // 交付字节明显小于 depthByteBudget 48000：40KB 才是真正生效的上限
    expect(r.payload.content_bytes).toBeGreaterThan(0);
    expect(r.payload.content_bytes).toBeLessThan(CONFIG.depthByteBudget);
    // 交付汉字数落在「约 12000+」这个量级（设计 §四-4 的实测边界）
    expect(Array.from(r.payload.content).length).toBeGreaterThan(10_000);
  });

  it("40KB 截断后仍可续读：沿 next_content_offset 前进不卡死", async () => {
    const first = await readSection(DEEP_DOC, { depth: 1 });
    const next = await readSection(DEEP_DOC, { depth: 1, offset: first.payload.next_content_offset! });
    expect(next.envelope.error).toBeUndefined();
    expect(next.payload.content.length).toBeGreaterThan(0);
    expect(next.responseBytes).toBeLessThanOrEqual(CONFIG.outlineWindowMaxBytes);
  });
});
