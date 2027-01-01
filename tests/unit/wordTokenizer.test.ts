/**
 * 词级切词策略单测（DESIGN 20261009 tags切词策略可插拔，裁定 T2/T3/T4）。
 * 覆盖：icu 整词切分样例、英文词元与 tokenize 逐字一致、配置三值派发、
 * 显式 jieba 未装回退并 warning（探测打桩）、auto 未装静默回退、jieba 适配缝。
 */
import { describe, expect, it } from "vitest";
import { tokenize } from "../../src/search/tokenizer.js";
import { createIcuTokenizer } from "../../src/util/text/wordTokenizer.js";
import {
  createJiebaTokenizer,
  loadJieba,
  resolveTagTokenizer,
  type JiebaProbe,
} from "../../src/search/wordTokenizer.js";

describe("icu 切词（裁定 T2）", () => {
  const tk = createIcuTokenizer();

  it("CJK run 出词典级整词；单字词元原样保留（剔除交给 tags 的长度闸）", () => {
    expect(tk.words("熬夜的双层解释")).toEqual(["熬夜", "的", "双层", "解释"]);
    expect(tk.words("静、低成本爱好与迷走神经")).toEqual(["静", "低成本", "爱好", "与", "迷走神经"]);
  });

  it("整段文本：英文/数字照旧，CJK 交策略，标点不产出词元", () => {
    expect(tk.words("## 配置 {5-20} npm install")).toEqual(["配置", "5", "20", "npm", "install"]);
  });

  it("英文词元行为与既有 tokenize 逐字一致（裁定 T2 硬要求）", () => {
    for (const text of ["npm install --force v2.0 beta_1", "Hello World_test 123 456.78", "the and of CONFIG upper"]) {
      expect(tk.words(text)).toEqual(tokenize(text));
    }
  });

  it("已知上限：ICU 词典未收录的词拆成单字，不产假词（裁定 T2）", () => {
    expect(tk.words("铁律")).toEqual(["铁", "律"]);
  });

  it("多段 CJK 与英文混排批量切分：保持原词序，且绝不跨标点或英文拼接相邻 CJK 片段", () => {
    // 若跨标点拼接，"迷走，神经" 会被误合成整词 "迷走神经"；批量换行隔离后须分别保持 ["迷走", "神经"]
    expect(tk.words("迷走，神经 alpha 熬夜的双层解释 beta 静")).toEqual([
      "迷走",
      "神经",
      "alpha",
      "熬夜",
      "的",
      "双层",
      "解释",
      "beta",
      "静",
    ]);
  });
});

describe("jieba 适配缝（裁定 T4）", () => {
  it("cut 输出里的标点/空白被滤掉，只留 CJK 词", () => {
    const probe: JiebaProbe = { cut: () => ["迷走", "神经", "，", " ", ""] };
    const tk = createJiebaTokenizer(probe);
    expect(tk.words("迷走神经与")).toEqual(["迷走", "神经"]);
  });

  it("真包可用时 loadJieba 返回带词典的探针（本仓 devDependency，切分质量抽查）", async () => {
    const probe = await loadJieba();
    expect(probe).not.toBeNull();
    expect(probe!.cut("迷走神经与熬夜")).toEqual(["迷走神经", "与", "熬夜"]);
  });
});

describe("resolveTagTokenizer 配置派发（裁定 T3）", () => {
  it("icu：固定内置实现，零探测", async () => {
    const { tokenizer, warning } = await resolveTagTokenizer("icu", () => Promise.resolve(null));
    expect(tokenizer.name).toBe("icu");
    expect(warning).toBeUndefined();
  });

  it("jieba 可用：用 jieba", async () => {
    const { tokenizer } = await resolveTagTokenizer("jieba", () => Promise.resolve({ cut: (t: string) => [t] }));
    expect(tokenizer.name).toBe("jieba");
  });

  it("显式 jieba 未装：回退 icu 并回传英文 warning（stderr 点名由入口负责）", async () => {
    const { tokenizer, warning } = await resolveTagTokenizer("jieba", () => Promise.resolve(null));
    expect(tokenizer.name).toBe("icu");
    expect(warning).toBe(
      'tagTokenizer="jieba" but @node-rs/jieba is unavailable (not installed or failed to load); falling back to built-in ICU segmentation',
    );
  });

  it("auto 未装：静默回退 icu，不作异常点名", async () => {
    const { tokenizer, warning } = await resolveTagTokenizer("auto", () => Promise.resolve(null));
    expect(tokenizer.name).toBe("icu");
    expect(warning).toBeUndefined();
  });

  it("探测本身抛异常视为未安装，不外溢", async () => {
    const { tokenizer, warning } = await resolveTagTokenizer("jieba", () => Promise.reject(new Error("boom")));
    expect(tokenizer.name).toBe("icu");
    expect(warning).toBeDefined();
  });
});
