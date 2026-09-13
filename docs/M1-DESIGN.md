# SmartRead MCP — M1 技术设计文档

版本：v1.0-M1 ｜ 状态：待确认
范围修订已并入：技术栈 TypeScript（Node ≥ 20, ESM）；v1 仅支持 Markdown。

---

## 1. M1 里程碑边界

**交付**：项目脚手架、stdio transport 握手、`smart_read` 工具注册（router 返回 mock envelope）、SessionManager 基础实现（含 TTL 惰性清理、LRU 上限）、InMemoryTransport 冒烟测试。

**不做**（M2+）：mdast 真实解析、read_section/search/status 业务逻辑、降级引擎完整实现、README。

---

## 2. 技术栈与依赖清单（package.json）

```jsonc
{
  "name": "smart-read-mcp",
  "version": "0.1.0",
  "description": "Structure-aware progressive document reading MCP server",
  "type": "module",
  "engines": { "node": ">=20" },
  "bin": { "smart-read-mcp": "dist/index.js" },
  "files": ["dist", "README.md"],
  "scripts": {
    "build": "tsc",
    "dev": "tsx src/index.ts",
    "test": "vitest run"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.12.0",
    "remark-parse": "^11.0.0",
    "unified": "^11.0.0",
    "js-tiktoken": "^1.0.0",
    "zod": "^3.23.0"
  },
  "devDependencies": {
    "typescript": "^5.5.0",
    "vitest": "^3.0.0",
    "tsx": "^4.0.0",
    "@types/node": "^20.0.0"
  },
  "publishConfig": { "access": "public" }
}
```

禁止依赖（反模式清单第 3 条）：向量库、任何网络 API 客户端、格式转换库、NLP 分词库。remark 生态自带依赖均为纯解析库，无网络行为。

## 3. 目录结构

```
src/
  index.ts               # 入口：StdioServerTransport 启动 + SIGINT/SIGTERM 干净退出
  server.ts              # McpServer 组装、smart_read 注册（zod schema）
  router.ts              # Action Router：action → pipeline 分发（M1 返回 mock）
  envelope.ts            # 信封构造器 + next_actions_hint 生成
  config.ts              # 全部阈值常量（单一来源）
  tokenEstimator.ts      # js-tiktoken(cl100k_base)，失败降级 字符/4 并标注
  pipeline/
    formatDetector.ts    # 扩展名 + 魔数嗅探（防 .md 后缀的二进制）
    normalizer.ts        # v1 直通实现，保留接口（v2 接转换器）
    structureParser.ts   # remark-parse → mdast → 标题树（M2 实现，M1 定义接口）
    sectionIndexer.ts    # 稳定 section_id / line_range / token / preview（M2）
  session/
    sessionManager.ts    # 会话表 + TTL 惰性清扫 + per-session LRU(10) 文档桶
  search/
    tokenizer.ts         # CJK bigram + 英文词边界（M4）
    bm25.ts              # TF-IDF/BM25 打分（M4）
tests/
  smoke/                 # InMemoryTransport 握手 + 冒烟
  unit/                  # 各模块单测
  fixtures/              # 见 §7
docs/
  M1-DESIGN.md
```

## 4. 核心接口签名

### 4.1 类型与信封（src/types.ts, src/envelope.ts）

```ts
export type Mode = "structured" | "degraded_summary" | "degraded_chunks" | "plain_text";
export type Action = "overview" | "read_section" | "search" | "status";

export interface SmartReadArgs {
  path: string;
  action?: Action;            // 默认 overview
  section_id?: string;        // read_section 必填
  depth?: number;             // 默认 0
  query?: string;             // search 必填
  session_id?: string;
  content_offset?: number;    // 续读字符偏移（UTF-16 code unit，见 §5.2）
}

export interface Envelope {
  session_id: string;
  document_id?: string;
  mode: Mode;
  mode_reason?: string;       // mode != structured 时必填
  token_estimate: number;
  payload: unknown;
  next_actions_hint?: string[];
  notices?: string[];         // 缓存失效等提示
  // read_section 截断时 payload 内含：truncated / remaining_tokens / next_content_offset
}
```

错误策略：**工具永不向协议层抛业务异常**。文件不存在、二进制、解析失败等一律 in-band 信封（`mode: plain_text` + `mode_reason`）。仅 zod 参数校验失败走协议错误（-32602），这是"用法错误"而非"阅读失败"。

### 4.2 Pipeline 接口

```ts
// formatDetector.ts — v1 收缩为扩展名 + 魔数嗅探
export type DetectResult =
  | { ok: true; absPath: string }
  | { ok: false; reason: string };   // 非 .md/.markdown、文件不存在、二进制魔数（%PDF、PK\x03\x04、\x00 字节密度等）

export function detect(rawPath: string, firstBytes: Buffer): DetectResult;

// normalizer.ts — v1 直通
export interface NormalizedDoc { source: string; convertedFrom: string | null }
export function normalize(source: string): NormalizedDoc;

// structureParser.ts — M2 实现；M1 仅冻结签名
export interface HeadingNode {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  titleText: string;            // 去除行内标记后的纯文本（NFC）
  startLine: number;            // 1-based，来自 node.position
  endLine: number;
  children: HeadingNode[];
}
export interface ParseResult {
  headings: HeadingNode[];      // 树
  sourceText: string;           // 全文（session 缓存用）
}
export function parseStructure(source: string): ParseResult;   // remark-parse + mdast，禁止正则解析标题

// sectionIndexer.ts — M2 实现；M1 仅冻结签名
export interface SectionNode {
  id: string;                   // 见 §5.1 稳定性方案
  title: string;                // 原文标题行（含 # 前缀）
  level: number;
  lineRange: [number, number];
  tokenEstimate: number;
  preview: string;              // 首 80 字符
  children: SectionNode[];
}
export function indexSections(result: ParseResult): { roots: SectionNode[]; index: Map<string, SectionNode> };
```

### 4.3 SessionManager

```ts
export interface DocState {
  documentId: string;           // sha256(absPath + mtimeMs + size) 前 12 位
  absPath: string;
  mtimeMs: number;
  mode: Mode;
  source: string;
  roots: SectionNode[];
  index: Map<string, SectionNode>;
  tokenEstimateMethod: "tiktoken" | "heuristic";
  readHistory: string[];        // 有序、去重
  currentFocus?: string;
  lastAccess: number;
}

export interface Session {
  id: string;                   // "sess-" + 随机 12 位
  createdAt: number;
  lastAccess: number;
  docs: LRUCache<string, DocState>;  // 容量 10，按 docKey= documentId，LRU 淘汰
}

export class SessionManager {
  getOrCreate(sessionId?: string): Session;
  getDoc(session: Session, documentId: string): DocState | undefined;
  putDoc(session: Session, state: DocState): void;   // LRU 写入
  sweep(): void;               // 惰性调用：每请求顺带清理 TTL 30min 过期会话
}
```

LRU 自实现（约 30 行 Map 封装），不引入 lru-cache 依赖。`sweep()` 在 `router.handle` 入口统一调用，不设定时器。

### 4.4 Router（M1 mock）

```ts
export async function handleSmartRead(args: SmartReadArgs, sessions: SessionManager): Promise<Envelope>;
// M1: overview 返回 mock 结构树 + hint；其余 action 返回 "M2 实现" 占位信封
// M1 已真实实现：session 创建/复用、TTL sweep、LRU 行为
```

## 5. 三个高风险点设计（重点审查项）

### 5.1 section_id 稳定性生成方案

**目标不变式**：同一文档内容 → 同一 id 集合；标题文本不变、顺序不变的章节在其它标题增删后 id 尽量不变；绝不基于数组下标。

**算法**（sectionIndexer 内实现）：

1. **逐标题 slug**：取 `titleText`（mdast 纯文本，已去行内标记），NFC 归一化 → 转小写（仅 ASCII 字母）→ 保留 `[\p{L}\p{N}_-]`（含 CJK，按 Unicode 属性类匹配）→ 其余字符折叠为单个 `-` → 去首尾 `-`。
   - CJK 保留原文（如 `架构总览`），不做拼音转换。
2. **路径拼接**：从根到当前标题的全部 slug 用 `--` 连接，前缀 `s-`。
   - 例：`s-架构总览--服务划分--网关层`。
3. **同名去重**：对**完整路径 slug** 维护出现计数器；第 2/3… 次出现追加 `-2` / `-3`。
   - 例：文档两处出现 `FAQ > 通用问题` → `s-faq--通用问题` 与 `s-faq--通用问题-2`。
4. **id 赋值时机**：解析（parseStructure）完成后立即赋值并随 DocState 缓存——同一会话内 read_section/overview 复用缓存中的 index，不重复解析，天然稳定；mtime 变化才重解析，重解析后 id 基于内容重算。

**降级模式的 id**：`degraded_summary` 的段落组用 `chunk-1`、`chunk-2`…（组序号在该文档该模式下是内容稳定的——分组由段落边界决定，前面段落不变则后面编号不变，符合"内容定 id"精神）。

**已知取舍（写入文档，不算违规）**：修改某标题文本会使其子树 id 变化——这是内容寻址的固有属性，由 mtime 失效提示机制告知 Agent 刷新 overview。

**测试**（M2 落地，M1 定义用例）：
- 同一会话两次 overview → id 集合全等。
- 文档**末尾**新增一个章节 → 原有全部 id 不变。
- 两处同名标题路径 → `-2` 后缀正确。
- 标题含 emoji / 行内代码 / 标点 → slug 不含非法字符且可稳定复现。

### 5.2 content_offset 续读语义与边界

**语义定义**：`content_offset` = 该节完整原文 content 字符串上的 **UTF-16 code unit 偏移**（即 JS `String.slice` 语义）。文档中写明此定义，Agent（LLM）拿到的 `next_content_offset` 直接回传即可，无需自己计算。

**截断流程**（read_section 单节内容 > `sectionTokenBudget`(3000) token 时）：

```
full = 节完整原文
windowStart = content_offset ?? 0
window  = full.slice(windowStart)
cutAt   = 预算对应的字符上限内，向前找最近的 "\n\n"（段落边界）
          找不到 → 硬切在字符上限处（但必须按码点对齐，见下）
content = window.slice(0, cutAt)
payload: { content, truncated: cutAt < window.length,
           remaining_tokens: estimate(window.slice(cutAt)),
           next_content_offset: windowStart + cutAt }
```

**边界规则**：
1. `next_content_offset = windowStart + 实际交付的字符数`，Server 端算好回传，Agent 原样透传。
2. offset ≥ full.length → 返回空 content、`truncated: false`、notices 注明"已到节末尾"，不报错。
3. offset 落在段落中间 → 从 offset 原样开始（不回退到段首——回退会导致重复内容），后续截断仍在段落边界。
4. **码点对齐**：硬切 fallback（窗口内无 `\n\n`）时，若切点落在代理对（如 emoji）中间，回退 1 个 code unit 对齐码点。CJK 双字节字符在 UTF-16 中是单 code unit，天然安全。
5. 响应 `next_actions_hint` 在 truncated 时必须含 `read_section(section_id='...', content_offset=<next>)` 示例。

**边界测试用例**（M2 落地）：
- 巨型节（>8000 token，fixture 提供）→ 首次返回 truncated=true，断言 content 以段落边界结尾（`content.endsWith("\n\n")` 或末段完整）。
- 用 next_content_offset 循环续读至 EOF，拼接结果 === 节完整原文（**无丢失、无重复**——这是 Q1 裁定的核心闭环）。
- offset 恰等于 content 长度 → 空 + 到末尾提示。
- offset 超长（> length）→ 空内容 + notice，不抛错。
- 切点在 emoji（代理对）处 → 断言返回字符串 `JSON.stringify` 后不含孤立代理项（`\uD83C` 结尾）。

### 5.3 InMemoryTransport 冒烟测试矩阵（含握手失败路径）

| # | 用例 | 断言 |
|---|------|------|
| S1 | initialize → initialized 正常握手 | 返回 serverInfo.name/version；capabilities 含 tools |
| S2 | tools/list | 恰好 1 个工具 `smart_read`；inputSchema.required 含 `path`；properties 含全部 6 参数 |
| S3 | 未 initialize 就 tools/call | 抛 McpError（协议层错误码），验证 SDK 行为被正确透传 |
| S4 | zod 校验失败：path 缺失 / action 非法枚举 | 协议错误 -32602，错误信息含字段名 |
| S5 | action=overview 正常调用（M1 mock） | 返回合法 Envelope JSON：session_id 生成、mode 字段存在、next_actions_hint 含 read_section 示例 |
| S6 | 带 session_id 复用调用 | 两次调用 session_id 一致 |
| S7 | 未知参数混入 | zod strict 模式拒绝（.strict()），-32602 |
| S8 | 单工具红线回归 | tools/list 长度 === 1（反模式清单第 1 条的自动化守卫） |

失败路径覆盖：S3、S4、S7 为握手/协议失败路径；M2 后补充 in-band 失败路径（文件不存在、二进制 .md → 信封 mode_reason，协议层 200 成功）。

## 6. 全局配置（src/config.ts）

```ts
export const CONFIG = {
  sectionTokenBudget: 3000,      // Q1 单节截断阈值
  depthTokenBudget: 8000,        // Q2 depth 展开总预算
  sessionTtlMs: 30 * 60_000,     // TTL 30min，惰性清扫
  perSessionDocLimit: 10,        // Q3 LRU 上限
  overviewPreviewChars: 80,
  searchContextChars: 200,
} as const;
```

## 7. 测试 fixtures（M2 起使用，M1 先建目录与占位）

| 文件 | 用途 |
|------|------|
| `large-3-level.md` | 三级标题 >20000 token，**内含单节 >8000 token 巨型节**（Q1/Q2） |
| `code-block-hash.md` | 代码块内含 `#` 注释（验证 mdast 不被代码块内的 # 骗到） |
| `duplicate-headings.md` | 同名标题去重后缀 |
| `no-heading-prose.md` | 无标题散文 → degraded_summary |
| `empty.md` | 空文件 → Level 2 |
| `binary-as-md.md` | 二进制伪装 .md → Level 2 魔数嗅探 |
| `small-50-lines.md` | 小文件仍走 overview（概览优先原则） |
| `astral-chars.md` | emoji/生僻字标题与正文（码点边界） |

已删除：损坏 PDF、Python 文件（v1 范围外）。

## 8. M1 验收清单

- [ ] `npm run build` 零错误；`npm test` 全绿
- [ ] stdio 启动：`node dist/index.js` 可被 inspector 连接握手
- [ ] S1–S8 冒烟矩阵全通过
- [ ] SessionManager：无 session_id 自动生成；TTL 过期惰性回收；LRU 超过 10 淘汰最久未访问（单测覆盖）
- [ ] SIGINT/SIGTERM 后进程干净退出（exit code 0）
- [ ] 反模式自查：仅 1 个工具注册（S8 自动守卫）；无向量库/网络依赖（package.json 审查）

## 9. 里程碑映射（后续）

- **M2**：structureParser/sectionIndexer 真实实现（§5.1 算法）、overview/read_section 完整逻辑、Q1 续读闭环 + Q2 depth 预算截断、AC-1 测试
- **M3**：降级引擎三级 + formatDetector 魔数嗅探落地、mtime 缓存失效、AC-2/AC-3 测试
- **M4**：search（CJK bigram + BM25）、hint 完整化、README（安装/配置/四段式使用范式）、全量回归
