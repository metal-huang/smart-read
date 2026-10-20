# IMPL：structure_quality 词级口径重校准（第一批）

日期：2026-10-18（标定与实现均在本日完成）

## 背景

[IMPL 结构质量评分实验性降级](20261016_IMPL_结构质量评分实验性降级.md) 把评分退为默认关的实验性特性，遗留项是「四项指标的口径重校准」。本批处理其中与中文失真直接相关的两项：`lexical_cohesion` 与 `top_term_dispersion`。另两项（`heading_density`、`avg_paragraph_bytes`）已按字节口径标定，不在本批。

失败机理：`lexical_cohesion` 与 `top_term_dispersion` 都建立在 CJK bigram 切分上。bigram 的候选空间对两种语言不对称——英文一个词产出一个候选，中文 n 字 run 产出 n-1 个双字候选。同内容直译时中文的分母被系统性撑大，Jaccard 与熵都被压低，于是中文文档恒比英文同义文档分低。

## 裁定

用户 2026-10-17 讨论后拍板三条：

1. **改用词级切分**，不用 bigram。仓库已有 `search/wordTokenizer.ts` 的词级策略，直接复用，不引新的 NLP 依赖。
2. **不引人工停用词表**。停用词若靠人写，语言覆盖面与维护成本都不可控；改用语言中立的自适应口径。
3. **评分器锁 ICU**，即使调用方把 `tagTokenizer` 配成 `jieba` 也不跟随。理由：jieba 只改 CJK 侧，会把中英偏差拉大；且「装没装 @node-rs/jieba」会让同一份文档在不同机器上不同分，评分不可复现、无法在本地做确定性测试。

开关状态与「实验性」定位**不变**——本批只改口径，不改默认值。

## 实现落点

| 文件 | 改动 |
| :--- | :--- |
| `src/pipeline/structureScorer.ts` | 衔接率与离散度改用 `createIcuTokenizer()`；新增 `functionalWords` 自适应停用词；`COHESION_CAP` 0.12 → 0.18；`scoreStructure` 签名回到两参（不接收 `tagTokenizer`） |
| `src/router.ts` | `scoreStructure(parse, totalBytes)` 调用点回退，不再传 tags 策略 |
| `src/types.ts` | `ScoreMetrics.lexical_cohesion` 注释改为词级口径 |
| `src/config.ts` | `scoreWeights` 注释回写本批结论 |
| `src/search/tokenizer.ts` | 删除随 bigram 口径一起废弃的 `bigramSet()`；`jaccard` 保留（词级复用） |
| `tests/unit/structureScorer.test.ts` | 新增 fixture 排序断言与中英直译回归用例 |

### 自适应停用词

```
functionalWords(paraTokens):
  n = 段落数
  n < 3 → 返回空集（不做过滤）
  df[term] = 含该词的段落数
  df[term] / n > 0.5 → 判为功能词，从衔接率与离散度中剔除
```

两条边界都是实测出来的，不是拍脑袋：

- **为什么要过滤**：词级切分下「的/是/在」「the/of/and」这类词几乎每段都有，会把相邻段落的 Jaccard 垫高到一个与主题无关的常数，衔接率失去判别力。实测中文真实语料上 `lexical_cohesion` 的 p50 是 0.045，若不过滤会整体抬到 0.1 以上，逼近端点。
- **为什么 n < 3 不过滤**：n=2 时任何在两段都出现的词 df/n 恒为 1，过滤会把唯一的重叠信号清空，衔接率恒为 0。3 段起比值才有判别力。

早期试过「df ≥ 3 且 df/n > 0.5」的双条件（把最小段数当绝对值门槛），在 `messy-rambling.md`（3 段）上把 cohesion 从 0 抬到 0.0425、总分从 0.20 抬到 0.29——方向是错的（烂文档不该被抬分），故弃用绝对值门槛，只保留「n ≥ 3 才启用比值」。

### 端点标定

目标不是「定一个好看的端点」，而是**保持 0.3 / 0.6 两个档位阈值的语义不变**：让新口径下的总分分布对齐旧 bigram 口径下的分布。方法是以 `<local-corpus>/raw/fulltext` 的 3000 份真实中文长文（800–200,000 字符、3–400 段）为语料，扫 `COHESION_CAP` ∈ [0.14, 0.26]，比较新旧口径总分在 p05/p10/p25/p50/p75/p90/p95 七个分位上的 L1 距离。

最优解 `COHESION_CAP = 0.18`：L1 = 0.160，两口径均值差 0.0019。

| 分布 | p10 | p50 | p90 | mean | <0.3 | 0.3–0.6 | ≥0.6 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 旧 bigram 口径 | 0.24 | 0.30 | 0.42 | 0.319 | 49% | 48% | 3% |
| 新词级口径 | 0.26 | 0.31 | 0.39 | 0.321 | 38% | 61% | 1% |

低分档从 49% 降到 38%、中档从 48% 升到 61%，是重校准的预期方向：旧口径把相当一部分结构正常的中文文档误判为「稀疏结构」。高分档从 3% 降到 1%，因为旧口径下部分文档靠 bigram 的常数项蹭过了 0.6；新口径下 0.6 以上需要真实的标题密度与段落纪律。

### 离散度也一并换词级

`top_term_dispersion` 的候选词来源原本也是 bigram。单独换衔接率会留下同一份文档两套切分口径的错配。实测换词级后真实语料 dispersion p50 从 0.505 升到 0.573（中文双字候选被合并成整词后，高频词更集中），总分 p50 从 0.32 降到 0.31；中英对照 en/zh 比值 0.984（bigram 是 0.969），方向一致。故一并换。

### jieba 不参与评分

同一份中英直译对照下，en/zh 总分比：

| 切分策略 | en/zh |
| :--- | ---: |
| ICU | 1.14 |
| jieba | 1.59 |

jieba 的分词颗粒度对中文更细（英文侧完全不受影响），反而把偏差拉大；且用户机器装没装包会让结果漂移。评分器因此硬锁 `createIcuTokenizer()`，与 `Runtime.tagTokenizer` 完全解耦。

## 实测结果

### 语言不变性（本批主判据）

同内容 7 段中英直译：

| 口径 | zh 总分 | en 总分 | en/zh |
| :--- | ---: | ---: | ---: |
| 旧 bigram | 0.641 | 0.790 | **1.233** |
| 新词级 + df 过滤 | 0.633 | 0.621 | **0.981** |

### fixture 排序（新口径）

| fixture | 段落 | score | lexical_cohesion | top_term_dispersion |
| :--- | ---: | ---: | ---: | ---: |
| `structured-3-levels.md` | 10 | 0.67 | 0.065 | 0.527 |
| `small-50-lines.md` | 6 | 0.66 | 0.056 | 0.508 |
| `no-heading-prose.md` | 5 | 0.29 | 0.023 | 0.251 |
| `messy-rambling.md` | 3 | 0.20 | 0.000 | 0.000 |

排序正确，且 `messy-rambling` 从旧口径的 0.29 降到 0.20，离 0.3 阈值有了实际余量（旧口径只差 0.01，测试余量偏薄）。

### 分量饱和诊断（旧口径为何挤在中间档）

旧口径下真实语料 `avg_paragraph_bytes` 分量 90% 饱和为 1.0（p10 就 0.995），`heading_density` 分量中位仅 0.071。总分挤在 0.3–0.6 是被段落长度分量的常数贡献托住的——这也是为什么端点标定必须对齐分布而不是对齐某个单点。

## 测试

- `tests/unit/structureScorer.test.ts`：新增「口径」describe，两条用例——
  - fixture 排序：`structured` / `small-50` 均严格高于 `no-heading-prose` 与 `messy-rambling`。
  - 语言不变性：同内容中英直译，`en/zh ∈ (0.85, 1.15)`。旧口径 1.23 会红，这是本批的回归闸。
- 既有「结构化 ≥0.6 / 烂文档 <0.3」用例在新口径下继续通过。

## 遗留

- **开关仍默认关**。本批只解决口径失真，不改实验性定位；恢复默认开需要另一次裁定，且应先补「真实语料上人工抽检分档合理性」的证据。
- `heading_density` 与 `avg_paragraph_bytes` 两项未动。它们在真实语料上的问题不是语言偏差，而是分量饱和（见上），属另一条线。
- DESIGN 回写：[M1 骨架](../../design/20260914_DESIGN_M1骨架.md) §5.4A 指标定义与测试要求已按新口径更新。
