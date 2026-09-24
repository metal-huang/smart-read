/**
 * Token 计量：唯一口径是折算，不跑真编码器（2026-09-24 裁定 23）。
 *
 * 为什么不用 BPE：各家模型的分词与词表都不同，我们本来就报不出"精确 token"；本项目也不在
 * 模型侧——文本交给客户端，计费按它自己的词表算，这里的数字只承担"这一窗大概多大"的提示
 * 职责。原先锁 cl100k 的做法还带来两个实际代价：中文长段上编码耗时随长度平方增长（实测单块
 * 2000 字 1.87 秒、4000 字 7.43 秒），装载全文与截断二分都走它；词表 1.1MB 打进发布包。
 *
 * 权重取"宁高不低"（预算封顶用它判断装不装得下，低估会超发）：cl100k 时代实测中文
 * 1.1–1.2 token/字、纯西文 JSON 约 3.3 字符/token、大纲条目混合文本约 1.4 字符/token，
 * 故取 1.5 与 1/3，对三类样本偏差 +30%／+10%／−4%。中文虚高可接受，混合文本基本持平。
 */
const CJK_LIKE = /[\u3000-\u303f\u3040-\u30ff\u3300-\u33ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
const CJK_TOKENS_PER_CHAR = 1.5;
const OTHER_CHARS_PER_TOKEN = 3;

/** 全文总量、节级规模、截断决策与 `token_estimate` 字段共用这一个函数 */
export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK_LIKE) ?? []).length;
  return Math.ceil(cjk * CJK_TOKENS_PER_CHAR + (text.length - cjk) / OTHER_CHARS_PER_TOKEN);
}
