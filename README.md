# SmartRead

[![CI](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml/badge.svg)](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/smart-read)](https://www.npmjs.com/package/smart-read)
[![node](https://img.shields.io/node/v/smart-read)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/smart-read)](https://github.com/metal-huang/smart-read/blob/main/LICENSE)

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
npm install && npm run build
```

Point your MCP client to `node "<repo>/dist/cli.js" serve` (also compatible with `node "<repo>/dist/index.js"`). Run `npm run build` after editing `src/`.

</details>

## Three Actions

CLI and MCP execute the same parser and renderer, producing identical bytes for the same file and section. Full parameter tables and response envelopes live in the [Full Tool Contract](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#tool-contract).

| Action | CLI | MCP tool | Capabilities |
| :--- | :--- | :--- | :--- |
| Outline | `smart-read file.md` | `smart_read_outline` | Heading tree with `{start-end children size_bytes}`, body `[tags]`, scalar frontmatter fields, and break-even `reading_guide` |
| Section | `smart-read file.md "Title"` or `--line N` | `smart_read_section` | Target section body with breadcrumb and direct children; splits at paragraph boundaries with continuation cursors when large |
| Search | `smart-read file.md --search "query"` | `smart_read_search` | Single-file grep-style locator returning ranked `line method: text` hits under section anchors; hit lines drill down directly |

## Architecture & Progressive Reference

Each underlying rule is documented in `docs/reference.md` and linked directly by topic:

- **Outline map & noise-free clue tags**: one row per section preserving verbatim source headings; body `[tags]` drop code-heavy tokens automatically (≥ 0.8 in-code ratio, table-free); duplicate sibling headings get ` (n)` display ordinals from the 2nd onwards; outlines > 80 entries fold into a 2-level skeleton; heading-less files degrade cleanly to paragraph groups (`paragraphs`). → [Outline syntax & tag rules](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#outline-format)
- **Section drill-down & staleness protection**: locate by heading and/or start line (copying a full outline row works directly); MCP enforces CAS concurrency via `doc_version` (or explicit `"unverified"` to read disk and receive the fresh stamp); truncated flat sections attach a `paragraph_map` clue menu for jumping via `start_from_line`. → [Section drill-down, stamps & paging](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#section-drilldown)
- **Search syntax & ranking**: BM25 main layer (CJK bigrams + unigrams) with zero-hit English typo fallback; supports `+required`, `-excluded`, `title:`/`body:`/`tag:` field scopes, per-line `/pattern/flags` regex with static backtracking guards, `case_sensitive`, and `rank=structure`; `[frontmatter]` and `[preamble]` hits are also drillable. → [Search syntax, regex guards & ranking](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#search-syntax)
- **CLI/MCP parity & read-only guarantee**: CLI strips JSON envelopes to plain text with exit codes `0` (ok) / `1` (not found) / `2` (usage/env error) and stderr-only diagnostics so stdout pipes cleanly into `grep`/`head`/`wc`; never writes to disk (save output via shell redirection). → [CLI & MCP parity](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#dual-interface)
- **Real byte budgets & hard limits**: `.md` / `.markdown` only (magic-number sniffing blocks disguised binaries), ≤ 2 MiB per file (`stat`-checked before reading); whole response ≤ 40 KB, per-section body gated at 18000 UTF-8 bytes or 6000 Unicode code points (never token estimates); in-memory parse cache (5 min TTL, 64 MiB cap). → [Hard limits & budget table](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#budgets-and-limits)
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
  No. Both CLI and MCP are strictly read-only, block disguised non-Markdown binaries via magic-number sniffing, and support fail-closed `allowedDirs` in `~/.smartread/config.json`.

## Reference Docs & Development

- **[Full Reference (English)](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md)** · **[完整参考手册（中文）](https://github.com/metal-huang/smart-read/blob/main/docs/reference.zh-CN.md)**
- **[Design Rulings](https://github.com/metal-huang/smart-read/blob/main/docs/tech/DECISIONS.md)** · **[PRD](https://github.com/metal-huang/smart-read/blob/main/docs/prd/20260914_PRD_%E7%BB%93%E6%9E%84%E6%84%9F%E7%9F%A5%E6%B8%90%E8%BF%9B%E5%BC%8F%E6%96%87%E6%A1%A3%E9%98%85%E8%AF%BB.md)** · **[AGENTS.md](https://github.com/metal-huang/smart-read/blob/main/AGENTS.md)** (source repository only; excluded from npm tarball)
- Local gates and benchmarks: [Development & checks](https://github.com/metal-huang/smart-read/blob/main/docs/reference.md#design-docs) (`npm run check` / `npm run check:full`).

## License

[MIT](https://github.com/metal-huang/smart-read/blob/main/LICENSE)
