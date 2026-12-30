---
name: smart-read
description: >-
  Read-only CLI for three narrow large-Markdown (.md/.markdown) scenarios where `rg` + line-range
  reads lose context or blow up output: (1) broad/multi-term search on long-line Markdown paragraphs
  where `rg` dumps multi-KB lines, (2) huge (>80 headings) or code-heavy Markdown outlines where
  `rg "^# "` captures fenced `#` comments and cannot fold, and (3) bounded reading of oversized
  sections (>18 KB) with semantic truncation cursors. Prefer `rg` + built-in file reader for exact
  keyword lookups, cross-file search, short files (<200 lines AND <8 KB), clean medium docs,
  verbatim full-text tasks, or non-Markdown files.
---

# SmartRead CLI

`smart-read` is a read-only CLI for a **narrow set of large-Markdown scenarios** — it is **not** a general replacement for `rg`/`grep` or your built-in file reader.

## When to Use vs. Prefer `rg` / Built-in Reader

- **Use `smart-read` ONLY when a `.md`/`.markdown` file hits one of these three cases:**
  1. **Broad or multi-term search on long-line Markdown** (e.g., prose / Chinese specs / PRDs where one physical line is 800–2,000+ bytes): raw `rg` dumps entire multi-KB lines; `smart-read --search` focuses 200-char windows around hits, ranks with BM25, groups hits under real section headings, and caps at 20 hits by default.
  2. **Huge or code-heavy Markdown outlines**: documents with > 80 headings (auto-folded to a 2-level skeleton) or heavy shell/Python/YAML fenced code blocks where `rg -n "^#{1,6} "` falsely matches `#` comments inside code blocks.
  3. **Bounded reading of oversized sections**: a single section > 18 KB / 6,000 codepoints where raw line-slicing risks dumping tens of kilobytes into context; `smart-read` prefers truncating on paragraph boundaries (falling back to code-point hard cuts when no paragraph break exists) and gives a `--content-offset` cursor (or mid-section entry via `--start-from-line`).

- **Skip `smart-read` and use `rg` + your built-in file reader instead when:**
  - **Exact keyword / symbol lookup**: `rg -n` answers in ~15 ms and 1 call; `smart-read` adds ~200 ms cold start and extra turns.
  - **Cross-file search across a directory or Markdown knowledge base**: `smart-read` is single-file only. Use `rg -l` / `fd` first, and only call `smart-read` on a candidate file if that file hits one of the 3 cases above.
  - **Short or clean medium docs**: files known to be short (`< 200 lines AND < 8 KB`), or clean docs with few code-block `#` comments where `rg -n "^#{1,6} "` + line-range read is shorter and faster than `smart-read`'s `{start-end}`/`[tags]` trailers.
  - **Verbatim full-text tasks** (full translation, line-by-line proofreading, exhaustive audit) or **non-Markdown files** (`.md`/`.markdown` only; other extensions exit `2`).

## Binary Check

Prefer a globally installed `smart-read`; fall back to `npx` when it is not on `$PATH`:

```bash
smart-read --version              # global install: npm install -g smart-read
npx -y smart-read --version       # zero-install fallback
```

## Core 3-Step Workflow

### 1. Get the Document Map (Outline)

```bash
smart-read <file.md>
```

Each line shows the verbatim heading, source line range, subsection count, exact UTF-8 byte size, and content tags:

```text
## 4. Section Title {94-136 3 11089} [budget, fallback, cursor]
```

- `{start-end children bytes}`: `start` is the exact source line to pass to `--line`; `bytes` tells you the cost before reading.
- `[tags]`: keywords present in the section body beyond its title.
- If the outline is truncated, stderr prints the exact continuation flags (`--outline-from-line N --doc-version STAMP`). Copy both flags verbatim to read the next window.
- **Single-heading giant files & flat wide outlines**: if the outline returns only 1–2 rows for a huge file (e.g. a 200 KB+ clip with just one `# Title` and no subheadings) or an oversized unfolded flat outline (hundreds of H1/H2 rows), do **not** page blindly through `--content-offset` — switch straight to `smart-read <file.md> --search "<terms>"` to find hit line numbers, then jump in with `--line <N> --start-from-line <hit_line>`.
- To read YAML frontmatter or preamble lines before the first heading verbatim in CLI mode, use `smart-read <file.md> --line 1` (CLI stdout always prints outline text only; `--frontmatter-raw` does not print raw YAML to stdout).

### 2. Read Only the Sections You Need

Locate by heading text (copied from the outline) **or** by start line number (`--line N` is fastest and immune to punctuation/escaping issues):

```bash
smart-read <file.md> "Section Title"
smart-read <file.md> --line 94
```

Useful section options:

- `--depth N` (`0`–`6`): include child subsections up to `N` levels deeper (use when a parent section has subsections and you want more than its direct intro).
- `--start-from-line N`: enter a very long section mid-way; starts at the beginning of the paragraph containing line `N`.
- `--content-offset N`: continue reading a truncated section. When truncated, stderr prints the exact flag (`smart-read: content truncated; continue with --content-offset <N>`).
- **Preamble lines** (content before the first heading) can be read directly with `--line 1` (or any line number in the preamble).

### 3. Search Inside a Document with Section Context

When you know the keyword, symbol, or pattern you want, go straight to `--search`:

```bash
smart-read <file.md> --search "query"
smart-read <file.md> --search "/regex/i" --limit 8
```

- Hits are grouped under their owning section heading with `{start-end}` and exact source line numbers. Every hit line is a valid anchor for `smart-read <file.md> --line <hit_line>`.
- Default limit is **20 hits** (raise with `--limit N` up to `100`, or lower to `--limit 5` for quick probes; output is also bounded by the 40 KB response budget).
- Additional search flags:
  - `--context N`: include `N` surrounding lines per hit.
  - `--case-sensitive`: case-sensitive matching (default is case-insensitive).
  - `--rank bm25|structure`: rank by BM25 relevance (`bm25`, default) or BM25 plus structural bonuses for title/shallow-heading/tag hits (`structure`; in regex mode, orders hits by section depth then line).
  - Values starting with `-`: use `--search="-exclude keep"` when starting a query with an exclusion term (queries cannot consist solely of exclusions), or escape/quote a literal leading dash (`--search="\-pattern"` or `--search='"-pattern"'`) so it is neither parsed as a CLI flag nor treated as an exclusion.

## Output, Exit Codes & Safety

- **Read-only**: `smart-read` never writes files (there is no `-o` flag). `stdout` contains only verbatim content (pipeable to `head`, `grep`, `wc`, or `> out.md`); diagnostics and truncation cursors go to `stderr`.
- **Exit codes**:
  - `0`: success (including heading-less Markdown degraded to paragraph chunks).
  - `1`: not found (no matching heading, out-of-range `--line`, or zero search hits).
  - `2`: usage or environment error (invalid flags, missing/unreadable/non-Markdown file).

## Large-Doc Delegation Pattern

When asked to analyze or summarize a very large specification (> 50 KB), delegate progressive reading with `smart-read` to a subagent and require verbatim source quotes with exact source line numbers in its report so the main context stays clean.
