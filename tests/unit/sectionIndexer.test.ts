/** SectionIndexer 单测：slug 稳定 id、同名去重、代码块内 #、降级 chunk、astral 标题（设计 §5.1）。 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { indexSections, slugify } from "../../src/pipeline/sectionIndexer.js";
import { CONFIG } from "../../src/config.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

describe("slugify", () => {
  it("CJK 保留、ASCII 小写、标点折叠、去首尾", () => {
    expect(slugify("架构总览")).toBe("架构总览");
    expect(slugify("Hello, World!")).toBe("hello-world");
    expect(slugify("  --测试--  ")).toBe("测试");
    expect(slugify("a__b-c")).toBe("a__b-c"); // \p{L}\p{N}_- 保留
  });

  it("emoji 标题产出合法且可复现的 slug", () => {
    const a = slugify("标题🚀表情");
    expect(a).toBe(slugify("标题🚀表情"));
    expect(a).not.toMatch(/^-|-$/);
  });

  it("超长标题的 slug 段按 sectionIdSlugMaxChars 限长且按码位切（2026-10-09 台账 P1-11）", () => {
    const slug = slugify("长".repeat(5000));
    expect([...slug].length).toBe(CONFIG.sectionIdSlugMaxChars);
    // astral 字符不按 UTF-16 码元腰斩
    const astral = slugify("🚀".repeat(5000));
    expect([...astral].length).toBeLessThanOrEqual(CONFIG.sectionIdSlugMaxChars);
    // 同前缀撞名由 allocateId 试空位保唯一（2026-11-22 起去重后缀是 `-dupN`，与真标题 slug 不同命名空间）
    const src = `# 父\n\n## ${"同".repeat(5000)}甲\n\nx\n\n## ${"同".repeat(5000)}乙\n\ny\n`;
    const { roots } = indexSections(parseStructure(src));
    const ids = roots[0].children.map((c) => c.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[1]).toBe(`${ids[0]}-dup2`);
  });
});

describe("同名节显示序号（2026-11-22 DESIGN 高重复标题文档适配 §三）", () => {
  /** 30 个同名节的日志形态：目录上第 2 个起要能区分，第 1 个不许动 */
  const LOG = Array.from({ length: 30 }, (_, i) => `## Tool: read\n\n第 ${i + 1} 轮的工具调用。\n`).join("\n");

  it("同一父节下同题第 2 个起序号递增，第 1 个为 1", () => {
    const { roots } = indexSections(parseStructure(`# 日志\n\n${LOG}`));
    const children = roots[0].children;
    expect(children).toHaveLength(30);
    expect(children.map((c) => c.meta.titleOrdinal)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it("只改显示形态：section_id、title 元数据、slug 规则一律不变", () => {
    const { roots, index } = indexSections(parseStructure(`# 日志\n\n${LOG}`));
    const children = roots[0].children;
    // title 逐字仍是原文标题行（D1 逐字保真）——序号是印刷层产物，不写进元数据
    expect(children.every((c) => c.title === "## Tool: read")).toBe(true);
    // id 沿用既有同名去重后缀（-2/-3…），与本方案的显示序号无关
    expect(children[0].id).toBe("s-日志--tool-read");
    expect(children[1].id).toBe("s-日志--tool-read-dup2");
    expect(children[29].id).toBe("s-日志--tool-read-dup30");
    expect(index.size).toBe(31);
  });

  it("不同父节下的同名标题各自从 1 起（跨父节不是「同名节」）", () => {
    // 真实语料形态：每道题都挂 (1)思路 / (2)我的答案，串组计数会把它们全编号（2026-11-22 实测踩到）
    const src = ["# 题集", "## 第1题", "#### （1）思路", "#### （2）我的答案", "## 第2题", "#### （1）思路"].join(
      "\n\n",
    );
    const { roots } = indexSections(parseStructure(src));
    const q1 = roots[0].children[0];
    const q2 = roots[0].children[1];
    expect(q1.children.map((c) => c.meta.titleOrdinal)).toEqual([1, 1]);
    expect(q2.children.map((c) => c.meta.titleOrdinal)).toEqual([1]);
  });

  it("行内标记嵌套成空纯文本时不被折成同一键（***● 标题*** 这类）", () => {
    // titleText 剥掉行内标记后是空串：按它分组会把互不相干的标题当成同名节
    const src = ["# 甲", "### ***● 快捷键速查表***", "### ***● 10个超好用插件***"].join("\n\n");
    const { roots } = indexSections(parseStructure(src));
    expect(roots[0].children.map((c) => c.meta.titleOrdinal)).toEqual([1, 1]);
  });

  it("无重名的文档：每个节序号恒为 1（目录因此逐字节不变）", () => {
    const { index } = indexSections(parseStructure(read("structured-3-levels.md")));
    expect([...index.values()].every((n) => n.meta.titleOrdinal === 1)).toBe(true);
  });
});

describe("section_id 唯一性：去重后缀与真标题 slug 不同命名空间（2026-11-22 审查返修）", () => {
  it("真标题字面以 ` (2)` 结尾时不与重复组的去重 id 撞键（撞了会整节被逐出索引）", () => {
    // 撞键现场：slugify("步骤 (2)") === "步骤-2"，正好等于重复组第 2 个的旧后缀 `-2`；
    // index.set 会用后者覆盖前者 ⇒ 真标题节从索引里消失，它的 tags/邻位/children 全跟着错。
    const src = ["# 根", "## 步骤 (2)", "## 步骤", "## 步骤"].join("\n\n");
    const { index, roots } = indexSections(parseStructure(src));
    const children = roots[0].children;
    // 三节都在索引里，且 id 两两不同
    expect(children).toHaveLength(3);
    expect(new Set(children.map((c) => c.id)).size).toBe(3);
    for (const child of children) expect(index.get(child.id)).toBe(child);
    // 真标题节仍是它自己（title 逐字、行号对得上）
    const real = children.find((c) => c.title === "## 步骤 (2)")!;
    expect(index.get(real.id)).toBe(real);
    expect(real.lineRange[0]).toBe(3);
    // 去重后缀落在不同命名空间，任何真标题 slug 都造不出 `-dupN` 这种形态之外的冲突
    expect(children.map((c) => c.id)).toEqual(["s-根--步骤-2", "s-根--步骤", "s-根--步骤-dup2"]);
  });

  it("真标题正好是 `X dup2` 时也不撞：allocateId 继续试到空位", () => {
    // `-dup2` 只是"下一个试的名字"，不是保留命名空间：真标题 `步骤 dup2` 的 slug 就是 `步骤-dup2`
    const src = ["# 根", "## 步骤 dup2", "## 步骤", "## 步骤"].join("\n\n");
    const { index, roots } = indexSections(parseStructure(src));
    const children = roots[0].children;
    expect(new Set(children.map((c) => c.id)).size).toBe(3);
    for (const child of children) expect(index.get(child.id)).toBe(child);
    expect(children.map((c) => c.id)).toEqual(["s-根--步骤-dup2", "s-根--步骤", "s-根--步骤-dup3"]);
  });

  it("id 分配仍是确定性的：同一输入两次索引得到同一套 id", () => {
    const src = ["# 根", "## 步骤 (2)", "## 步骤", "## 步骤", "## 步骤"].join("\n\n");
    const a = indexSections(parseStructure(src));
    const b = indexSections(parseStructure(src));
    expect([...a.index.keys()]).toEqual([...b.index.keys()]);
  });
});

describe("稳定 id 与树装配", () => {
  it("同名标题路径 → -2 去重后缀（duplicate-headings.md）", () => {
    const { index } = indexSections(parseStructure(read("duplicate-headings.md")));
    expect(index.has("s-faq--通用问题")).toBe(true);
    expect(index.has("s-faq--通用问题-dup2")).toBe(true);
  });

  it("代码块内的 # 不被识别为标题（code-block-hash.md）", () => {
    const { roots, index, structureLevel } = indexSections(parseStructure(read("code-block-hash.md")));
    expect(structureLevel).toBe("full");
    // 顶层仅 1 个 h1，二级 2 个 h2；代码块里的 # 行不算
    expect(roots).toHaveLength(1);
    expect(roots[0].children).toHaveLength(2);
    expect(index.size).toBe(3);
  });

  it("同一输入两次索引 → id 集合全等（确定性）", () => {
    const source = read("structured-3-levels.md");
    const a = indexSections(parseStructure(source));
    const b = indexSections(parseStructure(source));
    expect([...a.index.keys()].sort()).toEqual([...b.index.keys()].sort());
  });

  it("文档末尾追加章节 → 原有全部 id 不变（AC-1 稳定性）", () => {
    const before = indexSections(parseStructure(read("structured-3-levels.md")));
    const appended = read("structured-3-levels.md") + "\n# 新增章节\n\n这是末尾追加的内容。\n";
    const after = indexSections(parseStructure(appended));
    const oldIds = [...before.index.keys()];
    for (const id of oldIds) expect(after.index.has(id)).toBe(true);
    // 新章节 id 出现
    expect(after.index.has("s-新增章节")).toBe(true);
  });

  it("文档末尾删除章节 → 原有各节行号范围与 id 均不变（AC-1 稳定性）", () => {
    const source = read("structured-3-levels.md");
    const before = indexSections(parseStructure(source));
    const removed = before.roots.at(-1)!;
    const truncated = source
      .split("\n")
      .slice(0, removed.lineRange[0] - 1)
      .join("\n");
    const after = indexSections(parseStructure(truncated));
    for (const node of before.index.values()) {
      if (node.lineRange[0] >= removed.lineRange[0]) continue;
      expect(after.index.get(node.id)?.lineRange).toEqual(node.lineRange);
    }
    expect(after.index.has(removed.id)).toBe(false);
  });

  it("子树 size_bytes 含片段间换行，与完整实读原文的 UTF-8 字节精确相等", () => {
    const source = "# 父\n\n## 子\n\n正文。";
    const { roots } = indexSections(parseStructure(source));
    const root = roots[0];
    const child = root.children[0];
    expect(child.sizeBytes).toBe(Buffer.byteLength("## 子\n\n正文。", "utf8"));
    expect(root.sizeBytes).toBe(Buffer.byteLength(source, "utf8"));
    expect(root.sizeBytes).toBe(root.meta.directBytes + child.sizeBytes + 1);
  });

  it("astral 标题 id 合法（不含孤立代理项）且可索引", () => {
    const { index, structureLevel } = indexSections(parseStructure(read("astral-titles.md")));
    expect(structureLevel).toBe("full");
    for (const id of index.keys()) {
      expect(id).toMatch(/^s-/);
      // id 中不能存在孤立代理项：用 u 标志正则全文匹配成功即无孤立项
      expect(new RegExp(`^${id}$`, "u").test(id)).toBe(true);
    }
  });
});

describe("降级 chunk 模式", () => {
  it("无标题散文 → paragraphs，按预算累加成段落组（no-heading-prose.md）", () => {
    const { roots, index, structureLevel, structureLevelReason } = indexSections(
      parseStructure(read("no-heading-prose.md")),
    );
    expect(structureLevel).toBe("paragraphs");
    expect(structureLevelReason).toContain("grouped by paragraphs");
    // 整篇不足一个组预算 → 收成一组（分段粒度与不变式见 degradedChunks.test.ts）
    expect(roots.length).toBeGreaterThanOrEqual(1);
    expect(index.has("chunk-1")).toBe(true);
    expect(index.has(`chunk-${roots.length}`)).toBe(true);
    for (const node of roots) expect(node.meta.isChunk).toBe(true);
  });
});
