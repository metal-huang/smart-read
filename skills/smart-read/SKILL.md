---
name: smart-read
description: >-
  Structure-aware progressive reading for Markdown (.md/.markdown) files via the `smart-read` CLI.
  Use before reading Markdown documents of >=200 lines or >=8 KB (or unknown size: specs, PRDs,
  RFCs, design docs, long READMEs, technical notes) to inspect the outline first, search within a
  document with section context, and fetch only the sections needed. Skip if the file is known to
  be short (<200 lines AND <8 KB), non-Markdown, or requires verbatim full-text reading (full
  translation, line-by-line proofreading, byte-level audits).
---

# SmartRead CLI

Use the read-only `smart-read` CLI to read Markdown documents progressively — outline first, then targeted sections or section-anchored search — instead of dumping entire large `.md` files into context.

## When to Use vs. Skip

- **Use `smart-read`** for any Markdown (`.md` / `.markdown`) file of **>= 200 lines or >= 8 KB**, or whenever the file size is unknown (specs, PRDs, RFCs, design docs, architecture guides, changelogs, API references, long notes), when you need to understand its structure, locate specific topics, or inspect selected sections.
- **Skip `smart-read` and use your built-in file reader** when:
  - You already know the file is short (**both < 200 lines AND < 8 KB**) so a single direct read is cheaper than outline + section.
  - The task genuinely requires verbatim full text (full translation, line-by-line proofreading, exhaustive audit).
  - The file is not Markdown (`.md` / `.markdown`) — `smart-read` rejects non-Markdown files with exit code `2`.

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
