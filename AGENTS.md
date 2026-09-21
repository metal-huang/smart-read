# AGENTS.md — 协作 Agent 工作约定

> 本文件是跨 Agent 协作的项目级硬约束。改动核心文件时同步本文件；冲突时以本文 + docs/ 为准。

## 1. 项目一句话

SmartRead MCP：面向 Agent 的结构感知渐进式文档阅读 MCP Server（反向 RAG——读取时按文档结构现切，写入时零动作、零持久化）。产品定义与验收标准见 [PRD](docs/prd/20260914_PRD_结构感知渐进式文档阅读.md)。

## 2. 技术硬约束（违反即设计违规）

1. **工具集约定（2026-09-21 裁定）**：只暴露四个语义化阅读工具 `smart_read_outline` / `smart_read_section` / `smart_read_search` / `smart_read_status`，`session_id` 贯穿实现有状态会话；禁止增删工具、禁止改用单工具 + action 枚举路由（见 PRD 2.3.1）。
2. **零网络、零外部持久化**：不引入向量库、网络 API 客户端、落盘缓存；会话态仅存内存（TTL 30min 惰性清扫 + LRU 10 文档）。裁定例外仅一个：M4 本地语义模型（transformers.js，权重随包分发，严禁运行时联网下载）。
3. **严禁正则解析 Markdown 结构**：一律 remark-parse + mdast（`node.position` 提供行号）。
4. **section_id 基于内容**（标题路径 slug + 同名去重），严禁数组下标。
5. **截断必须可续读**：`truncated=true` 必带 `next_content_offset`；切点落在语义边界（段落 `\n\n`），硬切需码点对齐。
6. **业务失败走 in-band 信封**（mode + mode_reason），永不向协议层抛业务异常；仅用法错误（zod strict 校验、按动作必填缺失）走 -32602。
7. 禁止依赖清单见 [DESIGN §2](docs/design/20260914_DESIGN_M1骨架.md)；新增依赖须先在设计文档补裁定。

## 3. 文档体系（分层规则）

| 类型 | 位置 | 装什么 | 生命周期 |
| :--- | :--- | :--- | :--- |
| PRD | `docs/prd/` | 功能行为、接口契约、验收标准（不含技术实现） | 快照 |
| DESIGN | `docs/design/` | 技术方案、选型裁定、接口语义、错误分层 | 快照 |
| IMPL | `docs/tech/impl/` | 实现落地记录：校准常量、实现裁定、踩坑、文件清单 | 快照 |
| TECH/SPEC | `docs/tech/`、`docs/spec/` | 现状总结 / 长期规范 | 活文档 |

- **方案与实现分家**：DESIGN 只写"怎么做"的方案与裁定；校准值、实现细节、踩坑进 IMPL，DESIGN 原位留指针。
- **易腐值零抄写**：测试数/分数/进度等能现查的值不写进文档，只写"在哪查怎么查"（跑 `npm test`）；快照里的历史数值必须带日期。
- **改代码的会话负责同步文档**：触碰核心模块时同步 DESIGN/IMPL 对应小节，同一 commit 内完成。
- 命名：快照类 `YYYYMMDD_类型_主题.md`（日期=创建日）；归档加尾缀 `_归档YYYYMMDD.md`。

## 4. 工作流约定

- **验证命令**：`npm run build`（tsc 零错误）+ `npm test`（vitest 全绿）——两者过才算完成。
- **提交纪律**：每完成一个可交付单元主动提交；提交前 `git diff` 核对区块归属，禁止把他人未提交改动带进暂存区；多人/多 Agent 并行时尤其注意。
- **里程碑推进**：按 M1→M4（见 PRD 第七部分），每个里程碑收尾时：全量验证 → DESIGN/IMPL 同步 → 提交，IMPL 新开一篇按日期命名。
- **降级路径不抛异常**：任何失败路径（文件不存在/二进制/解析失败）都要有自动化测试。
