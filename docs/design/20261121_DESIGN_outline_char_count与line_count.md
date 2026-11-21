# DESIGN：outline 的 file_meta 增加 char_count（码点数）与 line_count（总行数）

> **交付状态：已完结，定稿日期 2026-11-21。** 查证：`git log 6c62af6..`（实现 91aae12）、定向测试 `tests/integration/outline-file-meta-counts.test.ts`、`npm run check:fast`。
> 日期：2026-11-21 · 状态：**已实现并审查收口（2026-11-21）**
> 范围：outline 的 `payload.file_meta` 增加 `char_count`、`line_count` 两个稳定字段；`size_bytes` 保留并明确其语义为磁盘字节（I/O 参考）。

## 一、问题与拍板

用户 2026-11-21 观察并拍板：**码点数（Unicode code points）与编码无关**——同一段文字无论存成 UTF-8/GBK/UTF-16，码点数不变；而**字节数与源文件编码强相关**（同一内容 GBK 存与 UTF-8 存字节数可差近一倍）。现行 `file_meta.size_bytes` 恰是**磁盘原始字节**（stat 读），Agent 拿它估“文档多大”会被编码误导。

故补一个**编码无关、分词器无关、模型无关**的稳定尺寸信号 `char_count`（码点数），另加零成本的 `line_count`（总行数）。

`size_bytes` 保留，但语义明确为**磁盘字节（I/O 参考）**，不再被当作“内容量/预算基准”。这与既有裁定一致：不输出 token 估算数（E1），只报客观量，让每个模型用自己的分词器换算。

## 二、契约

outline 的 `payload.file_meta` 增加两字段（UTF-8 字节体积小，不影响预算闸）：

| 字段 | 类型 | 含义 |
|---|---|---|
| `char_count` | number | **整个解码文档的 Unicode 码点数**（含 frontmatter 与换行符/CR；`for...of` 计，等同一份内容跨编码恒定） |
| `line_count` | number | **整个文档的总行数**（含 frontmatter；与行号坐标系一致：最大合法行号 = line_count） |

`size_bytes` 语义澄清为**磁盘原始字节（I/O 参考）**；描述里写清它与 `char_count` 的分工（一个随编码变、衡量 I/O；一个不随编码变、衡量内容量）。

- 计算：`char_count` 在解析期对 `source` 计一次数码点，存进 `ParsedDoc`（与 `totalBytes` 一样随缓存，避免每次 outline 重扫）。`line_count` 取行偏移表长度（`lineStarts.length`，与行号坐标一致）或等价来源。
- 只作用于 outline 的 `file_meta`（section/search 无 file_meta，本轮不加）。

## 三、不做

- 不加 `cost_tier`/`cost_drivers`/`sample_head`/语言占比/结构计数等蓝图其余字段（已有、重复、红线或超范围；见蓝图条目归档理由）。
- 不输出 token 估算（E1）。
- 不改 section/search payload、不改 MCP 参数（故 CLI 参数集不变、漂移守卫不受影响）。
- 不改 `size_bytes` 的取值（仍是磁盘字节），只澄清语义。

## 四、影响面

- `src/types.ts`：`ParsedDoc` 增加 `charCount: number`、`lineCount: number`（或复用现有字段）。
- `src/pipeline/`（解析处，如 structureParser/sectionIndexer）：解析期算 `charCount`（数码点）与 `lineCount`（行表长度）。
- `src/router.ts`：outline 的 `file_meta` 输出 `char_count`、`line_count`；`size_bytes` 描述性语义澄清（注释/文档）。
- 测试：UTF-8/GBK/UTF-16 同一内容 `char_count` 相等、`size_bytes` 不同（证明编码无关性）；`line_count` 与最大行号一致；`char_count` 对数含 emoji 的文档按码点不按码元（emoji 记 1）。
- 文档：README 双档 file_meta 字段说明；PRD；新 IMPL。

## 五、验收

1. UTF-8 文档：`file_meta.char_count` = 该文档码点数；`line_count` = 总行数。
2. **同一内容分别以 UTF-8 与 GBK 存盘的等价 fixture**：`char_count` 相等，`size_bytes` 不等（证明码点与编码无关、字节相关）。
3. 含 emoji 文档：`char_count` 按码点（emoji 记 1，不因 UTF-16 代理对记 2）。
4. `line_count` 与目录行/行号坐标一致（最大行号 = line_count）。
5. 默认响应体积小增不破预算；`check`/`check:perf`/`check:full` 全绿；跨模型独立审查后收口。
6. CLI 不受影响（无新参数；漂移守卫不受影响）。

## 六、交付顺序

1. 本 DESIGN 获批准。
2. 实现 + 测试 + 文档。
3. 新建 IMPL；跨模型独立审查；收口；蓝图条目归档（记：只落地 encoding+char_count+line_count，其余不做）。

> 实现记录见 [IMPL outline 的 char_count 与 line_count](../tech/impl/20261121_IMPL_outline_char_count与line_count.md)。
