# SmartRead

[![CI](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml/badge.svg)](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/smart-read)](https://www.npmjs.com/package/smart-read)
[![node](https://img.shields.io/node/v/smart-read)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/smart-read)](https://github.com/metal-huang/smart-read/blob/main/LICENSE)
[![Glama](https://img.shields.io/badge/Glama-MCP%20Server-5c6bc0)](https://glama.ai/mcp/servers/metal-huang/smart-read)

[中文](https://github.com/metal-huang/smart-read/blob/main/docs/README.zh-CN.md) · English

Progressive Markdown document reader for AI agents and terminals (one `smart-read` binary serving both CLI and MCP stdio). Fetch a line-numbered, byte-sized outline with clue tags first, then pull only the sections you need or locate keywords before drilling in — keeping large documents out of your context window. See the [architecture overview](https://metal-huang.github.io/posts/smart-read/) for design rationale and budget tradeoffs.

Documents are sliced at read time along their Markdown heading tree (reverse RAG): no vector database, no network calls, no on-disk cache (parse cache lives in process memory only), and zero runtime dependencies in the bundled package.

## Example

```bash
# 1. Fetch the outline: each row has {start-end children size_bytes} and body [tags]
$ smart-read docs/guide.md
# Deployment Guide {1-410 5 28200} [rollback, staging, env]
## 1. Prerequisites {9-45 0 1420} [node, token]
## 2. Database Migration {46-180 2 9850} [schema, lock, backup]
### 2.1 Zero-Downtime Rollout {82-140 0 4120} [dual-write, backfill]

# 2. Read only the target section (by heading or line number)
$ smart-read docs/guide.md "### 2.1 Zero-Downtime Rollout"
$ smart-read docs/guide.md --line 82

# 3. Search first, then drill into a hit line
$ smart-read docs/guide.md --search "dual-write"
```

## Setup

Requires **Node ≥ 20**.

**Claude Code (one-command MCP setup via `npx`):**

```bash
claude mcp add smartread --scope user -- npx -y smart-read serve
```

**Generic MCP config (`.mcp.json` / Claude Desktop):**

```json
{
  "mcpServers": {
    "smartread": {
      "command": "npx",
      "args": ["-y", "smart-read", "serve"]
    }
  }
}
```

**Global CLI install:**

```bash
npm install -g smart-read
smart-read docs/guide.md                   # document outline
smart-read docs/guide.md "Section Title"   # read section by heading
smart-read docs/guide.md --line 120        # read section containing line 120
smart-read docs/guide.md --search "query"  # search lines in document
smart-read docs/guide.md "Section Title" > out.md
```

**Agent Skill (on-demand CLI with zero permanent MCP schema overhead):** install the companion [skills/smart-read/SKILL.md](https://github.com/metal-huang/smart-read/blob/main/skills/smart-read/SKILL.md):

```bash
npx skills add metal-huang/smart-read
```

<details>
<summary>Run from a local clone</summary>

```bash
git clone https://github.com/metal-huang/smart-read.git
cd smart-read
pnpm install && pnpm run build
```

Point your MCP client to `node "<repo>/dist/cli.js" serve` (also compatible with `node "<repo>/dist/index.js"`). Run `pnpm run build` after editing `src/`.

</details>

## Three Actions

CLI and MCP execute the same parser and renderer, producing identical payload text for the same file and section (CLI appends a trailing `\n` if absent). Full parameter tables and response envelopes live in the [Full Tool Contract](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#tool-contract).

| Action | CLI | MCP tool | Capabilities |
| :--- | :--- | :--- | :--- |
| Outline | `smart-read file.md` | `smart_read_outline` | Heading tree with `{start-end children size_bytes}`, body `[tags]`, scalar frontmatter fields, and break-even `reading_guide` |
| Section | `smart-read file.md "Title"` or `--line N` | `smart_read_section` | Target section body with breadcrumb and direct children; prefers splitting at paragraph boundaries (falling back to code-point hard cuts when no paragraph break exists) with continuation cursors when large |
| Search | `smart-read file.md --search "query"` | `smart_read_search` | Single-file grep-style locator returning ranked `line method: text` hits under section anchors; hit lines drill down directly |

## Comparison & Measured Savings

SmartRead complements — rather than replaces — full-file readers, `grep`/`rg`, and vector RAG:

| Approach | Scope & Index | Context Cost | Structure Awareness | Drift / Staleness Protection | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Full read** (`Read` / `cat`) | Single file, zero setup | 100% of file every read | Full text in window (no map) | Live disk | Short files (`< 200` lines & `< 8` KB), full translation, verbatim audits |
| **`grep` / `rg` + line slice** | Multi-file, zero index | Low on unique hits; noisy on common terms | Line-level only (can cut mid-section) | None (line offsets silently drift after edits) | Cross-repo literal/regex search, raw stream speed |
| **Vector RAG** | Multi-doc, vector DB + embeddings | Top-K fixed chunks | Write-time chunks (can split arguments; no live TOC) | Stale until re-indexed | Large multi-document semantic / synonym search |
| **SmartRead** (`smart-read`) | Single Markdown doc, zero DB / zero disk cache | Outline map + needed sections only (≤ 40 KB cap) | Live heading tree, `[tags]`, breadcrumbs, paragraph-boundary paging | CAS `doc_version` stamp fails on file change | Long Markdown docs (`≥ 200` lines or `≥ 8` KB) for AI agents & terminals |

**Measured byte savings** (SmartRead tracks exact UTF-8 bytes rather than model-specific token estimates; full tables and methodology live in [Benchmarks & Measured Savings](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#benchmarks)):

- **1.24 MB structured Markdown outline** (`bench/corpus/structured-chapters.md`, `1,239,972` bytes / `1,040` sections; `pnpm run bench:perf`): the complete folded outline is **9,339 bytes** (**0.75%** of full text, **99.25%** smaller; whole MCP JSON envelope `JSON.stringify(envelope)` **11,446 bytes** / **0.92%**), delivered in 1 window.
- **Heading-less 600-paragraph prose** (`bench/corpus/flat-prose.md`, `154,820` bytes; `pnpm run bench:perf`): degraded paragraph-group outline is **715 bytes** (19 groups in 1 window, **0.46%** of full text).
- **Historical real-document 3-way QA evaluation** (`bench/eval/run.ts --corpus-root=<dir>`, 3 out-of-repo real documents / 9 QA cases, archived in the v1 eval report): **103,597 bytes** common total vs **401,084 bytes** for full-file reads (**−74.2%**); **195,694 bytes** (**−51.2%**) when also counting per-run MCP `tools/list` + `instructions` overhead (paid once per session in live MCP, or zero with the CLI Agent Skill). In live cold-start Claude Code runs (requiring local Claude CLI) on the same 9 cases, **9/9** answered accurately (**8/8** hit evidence on the first section call; 1 answered directly from search).

## Architecture & Progressive Reference

Each underlying rule is documented in `docs/reference.md` and linked directly by topic:

- **Outline map & noise-free clue tags**: one row per section preserving verbatim source headings; body `[tags]` drop code-heavy tokens automatically (≥ 0.8 in-code ratio; code-word detection needs no language word list); duplicate sibling headings get ` (n)` display ordinals from the 2nd onwards; outlines > 80 entries fold into a 2-level skeleton; heading-less files degrade cleanly to paragraph groups (`paragraphs`). → [Outline syntax & tag rules](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#outline-format)
- **Section drill-down & staleness protection**: locate by heading and/or start line (copying a full outline row works directly); MCP enforces CAS concurrency via `doc_version` (or explicit `"unverified"` to read disk and receive the fresh stamp); truncated flat sections attach a `paragraph_map` clue menu for jumping via `start_from_line`. → [Section drill-down, stamps & paging](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#section-drilldown)
- **Search syntax & ranking**: BM25 main layer (CJK bigrams + unigrams) with zero-hit English typo fallback; supports `+required`, `-excluded`, `title:`/`body:`/`tag:` field scopes, per-line `/pattern/flags` regex with static backtracking guards, `case_sensitive`, and `rank=structure`; `[frontmatter]` and `[preamble]` hits are also drillable. → [Search syntax, regex guards & ranking](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#search-syntax)
- **CLI/MCP parity & read-only guarantee**: CLI strips JSON envelopes to plain text with exit codes `0` (ok) / `1` (not found) / `2` (usage/env error) and stderr-only diagnostics so stdout pipes cleanly into `grep`/`head`/`wc`; never modifies documents or writes output files (save output via shell redirection; optional telemetry is off by default and writes local metadata logs only when explicitly enabled). → [CLI & MCP parity](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#dual-interface)
- **Real byte budgets & hard limits**: `.md` / `.markdown` only (magic-number sniffing blocks disguised binaries), ≤ 2 MiB per file by default (`stat`-checked before reading; configurable via `maxFileSizeBytes`, a fail-closed positive-integer security field); whole response ≤ 40 KB, per-section body gated at 18000 UTF-8 bytes or 6000 Unicode code points (never token estimates); in-memory parse cache (5 min TTL, 64 MiB cap). → [Hard limits & budget table](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#budgets-and-limits)
- **Encoding & config switches**: zero-dependency decoding order (UTF-8/UTF-16 BOM → strict UTF-8 → GB18030 fallback; UTF-32 explicitly refused, no garbled output); `~/.smartread/config.json` configures fail-closed `allowedDirs`, optional `chardet`/`@node-rs/jieba` probes, local metadata telemetry, and experimental switches (no config file = all paths allowed). → [Config, encodings & switches](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#config-and-encoding)

## When to Use & Delegation Pattern

- **Use SmartRead**: Markdown files ≥ 200 lines or ≥ 8 KB (or of unknown size).
- **Use built-in file readers directly**: short files (< 200 lines and < 8 KB), non-Markdown files, or tasks requiring verbatim full text (full translation, line-by-line proofreading, byte-level audits).
- **Agent delegation**: for one-pass digestion of large docs, delegate progressive reading to a subagent and require verbatim quotes with real line numbers in its report; for interactive Q&A, drill down turn-by-turn in the main session.

## FAQ

- **How is SmartRead different from vector-database RAG?**
  SmartRead slices Markdown files along their live heading tree at read time ("reverse RAG"): zero vector store, zero embedding model, zero network calls, and zero on-disk index cache. Every quote maps back to real source line numbers.
- **Why does SmartRead enforce real UTF-8 byte / code-point budgets instead of token estimates?**
  Tokenizer counts vary across models and drift over time. Fixed UTF-8 byte and Unicode code-point ceilings (40 KB max response, 18,000 bytes / 6,000 code points per section body) are deterministic, model-agnostic, and fast to check.
- **Should I connect SmartRead via MCP or via the CLI Agent Skill?**
  Use MCP (`npx -y smart-read serve`) when your client prefers structured tool calls with CAS `doc_version` stamps; install the companion CLI skill (`npx skills add metal-huang/smart-read`) when you want zero permanent MCP tool-schema tokens in your system prompt.
- **Does SmartRead ever modify files or call the network?**
  No. Both CLI and MCP never modify documents or make network calls (optional metadata-only telemetry under `~/.smartread/metrics/` is off by default), block disguised non-Markdown binaries via magic-number sniffing, and support fail-closed `allowedDirs` in `~/.smartread/config.json`.

## Reference Docs & Development

- **[Full Reference (English)](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md)** · **[完整参考手册（中文）](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md)**
- **[Design Rulings](https://github.com/metal-huang/smart-read/blob/main/docs/tech/DECISIONS.md)** · **[PRD](https://github.com/metal-huang/smart-read/blob/main/docs/prd/20260914_PRD_%E7%BB%93%E6%9E%84%E6%84%9F%E7%9F%A5%E6%B8%90%E8%BF%9B%E5%BC%8F%E6%96%87%E6%A1%A3%E9%98%85%E8%AF%BB.md)** · **[AGENTS.md](https://github.com/metal-huang/smart-read/blob/main/AGENTS.md)** (source repository only; excluded from npm tarball)
- Local gates and benchmarks: [Development & checks](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#design-docs) (`pnpm run check` / `pnpm run check:full`).

## License

[MIT](https://github.com/metal-huang/smart-read/blob/main/LICENSE)
