# SmartRead Reference

English · [中文](reference.zh-CN.md) · [Back to README](../README.md)

This reference documents the full SmartRead (`smart-read`) tool contract, response shapes, CLI/MCP parity, budgets and hard limits, encoding detection, configuration switches, and in-repo design docs. For quick setup and common commands, see [README.md](../README.md).

---

## 1. Core Model and Dual Interface

SmartRead cuts documents **at read time** along their Markdown structure (the opposite of write-time chunking in RAG). It requires no vector database, no network calls, and no on-disk cache (the parse cache lives in process memory only). The published package ships two standalone entry bundles (`dist/cli.js` and `dist/index.js`) with zero runtime dependencies.

Each response delivers only what is needed right now — an outline window, one section, or a hit list. Content budgets gate on **both UTF-8 bytes and Unicode code points (whichever is hit first)**, while whole-response budgets stay byte-only (40 KB). Sizes and truncation use real cursors rather than estimated tokens.

```text
smart_read_outline ──outline (one row per section)──▶ pick a row
        ▲                                      │
        │                        copy that row back: title + tail {start-end}
    continue cursor (also a line number)                ▼
                                          smart_read_section ──▶ only that section
```

> **Drill-down rule**: `smart_read_section` requires `heading` (the row's title text) and/or `section_line` (the start line from `{start-end}`) — **at least one** — plus the `doc_version` stamp returned by the previous response as a concurrency check. Without a stamp, `section` accepts only the exact string `"unverified"`, reading the current file on disk and returning the real stamp; omitting the field is rejected. The end line is printed in the tail and breadcrumb for navigation only and is not an input. Within the same stamp, mismatched coordinates still read the section and report the current range in `notices`. **When a real stamp does not match the current file version, the call fails outright**; re-fetch the outline to obtain a fresh stamp.

### 1.1 When to Use SmartRead vs. Native File Readers

**Default to outline-first for Markdown files ≥ 200 lines or ≥ 8 KB (or of unknown size)**: fetch the outline and drill down, or run search directly when you know the target keyword. Use the built-in file reader directly when:

- The file is already known to be short (both `< 200` lines and `< 8` KB);
- The file is not Markdown;
- The task genuinely requires verbatim full text (full translation, line-by-line proofreading, byte-level auditing).

Server instructions and tool descriptions express a default preference and do not override explicit user instructions.

**Delegation pattern**:

- **Digesting a large document in one pass**: delegate progressive reading to a sub-session or subagent. Explicitly name `smart_read_outline`, `smart_read_section`, and `smart_read_search` in its brief and require verbatim quotations with real source line numbers; the main session receives only the final report.
- **Interactive discussion**: call the three tools directly in the main session as follow-up questions narrow down what to read next.

<a id="dual-interface"></a>
### 1.2 Terminal CLI and MCP Parity

The same `smart-read` binary serves both humans/scripts (CLI) and agents (`smart-read serve` over stdio). Both execute the same parsing and rendering code, producing identical payload text for the same file and section (CLI appends a single trailing `\n` if absent).

| CLI | MCP tool |
| :--- | :--- |
| no action argument | `smart_read_outline` |
| positional heading, or `--line` | `smart_read_section` |
| `--search` | `smart_read_search` |

Flags mirror the MCP inputs: `--depth`, `--content-offset`, `--start-from-line` (section); `--context`, `--limit`, `--rank bm25|structure`, `--case-sensitive` (search); `--outline-from-line`, `--doc-version` (outline; MCP-only envelope toggles `frontmatter_raw` and `include_hints` have no CLI flags since CLI stdout prints plain payload text only).

- **Plain-text output**: the CLI strips the JSON envelope and prints the payload text — outline rows keep their `{start-end children size}` trailer and `[tags]`, section output is verbatim section text, and search output is the hit list as-is. No `structure_level`, `doc_version`, `payload_bytes`, hints, or notices appear on stdout, and there is no `--json` mode; use MCP when structured fields are needed.
- **Exit codes**: `0` success (including normal degradation such as a heading-less document), `1` not found (missing section, zero search hits, line outside every section), `2` usage or environment error (invalid arguments, missing or unreadable file). Diagnostics go to stderr only, keeping stdout pipeable into `head`, `grep`, `sed`, or `wc`.
- **Read-only**: the CLI never modifies documents or writes output files. Save output with shell redirection (`smart-read docs/a.md "Setup" > out.md`). There is no `-o` flag, so the CLI cannot clobber the document it reads (optional telemetry in §4.3 is off by default and writes local metadata logs only when explicitly enabled).

---

## 2. Calls and Responses

The excerpts below follow the current response contract. `doc_version`, `payload_bytes`, line numbers, and hit counts vary per document.

<a id="outline-format"></a>
### 2.1 Fetch an Outline

Call: `smart_read_outline({ path: "docs/prd/....md" })`

```jsonc
{
  "doc_version": "0cf1b7351f09",           // version stamp echoed by every response; required when drilling down
  "structure_level": "full",               // full=usable section tree / paragraphs=grouped by paragraph / none=no structure
  "payload_bytes": 1820,                   // UTF-8 bytes of JSON.stringify(payload) only
  "payload": {
    "file_meta": { "path": "D:/repo/docs/prd.md", "format": "markdown", "encoding": "utf-8", "size_bytes": 62345, "char_count": 20345, "line_count": 410 },
    "frontmatter": {
      "fields": { "title": "PRD: SmartRead MCP", "draft": "false" },
      "raw_omitted_chars": 412             // raw is omitted by default; pass frontmatter_raw=true to receive raw (capped at 4000 chars)
    },
    "structure": {
      "total_sections": 30, "max_depth": 3,
      "truncated": false, "next_outline_from_line": null, "remaining_entries": 0,
      "presentation": { "form": "tree", "folded_below_level": null, "encoding": "markdown" },
      "outline": "# PRD: SmartRead MCP — structure-aware progressive document reading for agents {1-410 8 28200} [decisions, v1, headings, outline, line-numbers]\n## Part 1: Background {9-81 5 3200} [background, motivation]\n### 1.1 The problem {11-22 0 366} [problem, paradigm, reading, full-text, three]"
    }
    // structure_quality is off by default (experimental). See Configuration below.
  },
  // next_actions_hint contains only functional hints by default; pass include_hints=true for fixed teaching samples.
  "notices": ["Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes"]
}
```

**Outline row syntax** (one row per section):

```text
### 1.1 The problem {11-22 0 366} [problem, paradigm, reading, full-text, three]
└──────── title, verbatim equal to that line in the source ────────┘└start-end┘ │ │    └ subtree size (UTF-8 bytes)
                                          │ └ child count: 0 = leaf; >0 = deeper levels exist
                                          └ start line = drill-down handle (the title text works too)
[..] after the tail = top 5 supplementary body clue words (tags), ranked by weighted score (tf × mild IDF × short-emphasis boost) with dynamic top-relative cutoff, ≤20 code points each, excluding words already in the title
(omitted when a section has no extra clue words beyond its heading)
```

- **Duplicate-title display ordinals**: when the same heading text appears ≥ 2 times under the same parent, the 2nd onwards prints ` (n)` after the title; the 1st does not. A log with 30 identical sections prints `## Tool: read`, `## Tool: read (2)`, …, `## Tool: read (30)`. Ordinals are display-only; copying the whole row strips the ordinal and tail before matching, while copying `## Tool: read` without an ordinal returns candidates rather than guessing.
- **Code-word filtering in tags**: any candidate word whose share of occurrences inside code (fenced/indented blocks and inline code) reaches 0.8 of its occurrences in that section is treated as a code word and dropped by default. No language word list is required.
- **Verbatim headings**: closing hashes `## Title ##`, extra spaces, inline markup, and hashless setext headings are preserved verbatim. Over-long titles beyond 2000 code points keep the first 2000 plus `...(over 2000 code points; truncated)` (reported in `notices`), and the truncated form still round-trips via `heading`.
- Depth follows the source heading level without rewriting; `{}` is stripped from the end of the line backwards so titles containing literal `{5-24 4 2629}` still round-trip intact.

<a id="section-drilldown"></a>
### 2.2 Read a Section

Call: `smart_read_section({ path: "docs/prd/....md", section_line: 11, doc_version: "<stamp from step 1>" })` (or pass `heading: "### 1.1 The problem"`). Give at least one of `heading` and `section_line`; when both are provided, `heading` locates and `section_line` verifies.

The response carries `content` (including the heading line), `line_range`, `section_path`, `breadcrumb`, a capped `children` prefix, and byte statistics. Bodies exceeding the per-section budget (default **6000 Unicode code points or 18000 UTF-8 bytes, whichever hits first**) prefer splitting at the nearest paragraph boundary (falling back to a code-point hard cut when no paragraph break exists) and return `next_content_offset`. If the child list is capped, `children_outline_from_line` points back to `smart_read_outline`. When a **flat section (no real subsections, non-degraded)** has truncated content and at least one candidate paragraph ≥ 40 UTF-8 bytes, it also carries `paragraph_map` (see §3.3) with `{start_line, size_bytes, clue}` entries for jumping via `start_from_line`. The prefix of each `clue` before any ellipsis is a verbatim snippet (≤ 20 code points), appending `…（省 N 字）` when truncated; treat it as a locator rather than a summary.

**Version stamp vs. coordinate handling**:

- `doc_version` matches the current file: a mismatched `section_line` still reads the section located by `heading` and reports the current range in `notices`.
- `doc_version` does not match: the call fails as a business failure; re-fetch the outline for a fresh stamp. `"Unverified"`, surrounding whitespace, and `"latest"` are treated as ordinary mismatches.
- `doc_version` is exactly `"unverified"`: `section` skips version comparison, reads the file on disk, returns the real 12-character stamp (never the sentinel), and adds a notice. Outline continuation still requires the previous window's real stamp, and search still rejects `doc_version`.

Example same-stamp coordinate notice:

```text
The supplied coordinate (line 4) does not match this section's current coordinates (the file version is unchanged because doc_version matches the current version): "1.1 The problem" now spans lines 7-9; content was read anyway
```

Ambiguous duplicate headings that cannot be disambiguated by `section_line` return candidate entries instead of guessing.

<a id="search-syntax"></a>
### 2.3 Locate Terms

Call: `smart_read_search({ path: "docs/prd/....md", query: "reverse RAG", limit: 3 })`

Search locates lines rather than reading whole sections: it returns a grep-style hit list (`line method: text`) ordered by relevance, with section anchor rows (`## Title {start-end}`) whenever the owning section changes. Hits outside any heading section carry region labels — `[frontmatter]` or `[preamble]` (degraded paragraph-group chunks do not print region labels).

```jsonc
{
  "structure_level": "full",
  "payload_bytes": 612,
  "payload": {
    "query": "reverse RAG",
    "total_hits": 8, "shown_hits": 3, "truncated": true,
    "results": "### 1.2 Positioning: reverse RAG {23-41}\n23 exact: ### 1.2 Positioning: reverse RAG\n25 exact: RAG and SmartRead are the same problem in opposite order—...\n27 exact: - **RAG chunks at write time**:...",
    "context_delivered": { "requested": 0, "lines": 0, "trimmed": false }
  },
  "next_actions_hint": ["smart_read_section(section_line=23, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")", "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"],
  "notices": ["Found 8 hits; limit=3 returned only the first 3. Raise limit (maximum 100) to see more, or narrow the query"]
}
```

Retrieval runs a BM25 main layer (bigrams plus CJK unigrams for Chinese); only when the entire document has zero hits does an English edit-distance fallback run (never expanding CJK, never mixed with the main layer). `exact` = line contains every query term, `partial` = only some, `fuzzy` = English spelling-variant fallback hit, `regex` = regular-expression mode match. Any hit line number can be passed directly to `smart_read_section(..., section_line=23, doc_version=...)`, including hits in `[frontmatter]` or `[preamble]` (which return the preamble region verbatim with `section_path: null`, paginated via `content_offset` when it exceeds the single-call budget).

### 2.4 Degradation and Explicit Refusal

Documents without headings degrade to paragraph groups (`structure_level: "paragraphs"`):

```jsonc
{
  "structure_level": "paragraphs",
  "structure_level_reason": "No heading structure detected; content is grouped by paragraphs",
  "payload": { "structure": { "outline": "(Paragraph group 1) {1-9 0 381}\n..." } }
}
```

Unsupported files are refused explicitly with `payload: null` as a business response envelope (no protocol-level exception):

```jsonc
{
  "structure_level": "none",
  "error": "v1 supports only Markdown (.md / .markdown); received extension .json: D:/repo/data.json. Convert the file to .md, or use the native Read/Grep tools"
}
```

**Judge failure solely by the presence of `error`**: `structure_level` reports how much structure was extracted and is independent of success or failure — a valid structured document with no matching section returns `structure_level: "full"` plus `error`.

---

<a id="tool-contract"></a>
## 3. Full Contract for the Three Tools

### 3.1 Shared Rules: Paths, Version Stamps, and Envelopes

- `path` is required on all three tools. Prefer absolute paths; relative paths resolve against client MCP roots (single hit reads that file, multiple hits return candidates, zero hits return file-not-found plus roots). When the client does not provide roots, resolution falls back to server cwd and states the resolved path in `notices`. Roots are a convenience anchor only; the allowlist still governs the final path.
- `doc_version` is a CAS version stamp, not a locator. Required on `section`; required on `outline` only with `outline_from_line`; not accepted by `search` (though always returned in responses). Stale stamps fail as business failures. `section` also accepts the exact string `"unverified"` to skip version comparison, returning the real 12-character stamp plus a notice.
- Successful responses omit `error`; business failures include `error` without throwing at the protocol layer. Only zod strict validation errors and missing action-specific required parameters return `-32602`.
- Top-level `payload_bytes` measures UTF-8 bytes of `JSON.stringify(payload)` only. `file_meta.size_bytes` is the on-disk byte size (encoding-dependent); `file_meta.char_count` is Unicode code points across the decoded document (including frontmatter and line breaks); `file_meta.line_count` is total line count (both encoding-independent). Outline rows, `children[].size_bytes`, and `content_bytes` / `direct_bytes` / `subtree_bytes` / `remaining_bytes` are exact UTF-8 bytes. `next_actions_hint` provides next-step guidance (some entries are `<…>` placeholder templates or explanatory prose); `notices` describes actual folding, truncation, degradation, path resolution, or presentation events.

### 3.2 `smart_read_outline`

| Parameter | Rule |
| :--- | :--- |
| `path` | Required, target `.md` / `.markdown` file |
| `outline_from_line` | Optional continue cursor, 1-based source line; resume the outline from there |
| `doc_version` | Required when `outline_from_line` is present; echo the stamp from the previous window |
| `frontmatter_raw` | Optional boolean, default `false`. When false, `payload.frontmatter.raw` is omitted and `raw_omitted_chars` equals the full frontmatter length. Set true to also return verbatim raw text (capped at 4000 characters) |
| `include_hints` | Optional boolean, default `false`. When false, `next_actions_hint` omits fixed teaching samples (`smart_read_section` and `smart_read_search` examples); functional hints are kept and the field is omitted when none remain. Set true to append fixed teaching samples (both `section` and `search` when entries exist; only the `search` sample on an empty outline window) |

- One row per section: `title {start-end children_count size_bytes}`, optionally followed by `[tags]`.
- **Duplicate-title display ordinal**: when the same heading text appears ≥ 2 times under the same parent, the 2nd onwards prints ` (n)`. `heading="Tool: read (2)"` locates the 2nd; `heading="Tool: read"` returns candidates.
- **Code words in tags**: candidate words with ≥ 0.8 in-code occurrence ratio are treated as code words (dropped by default, configurable to demote-only).
- `presentation.form`: `tree` = full tree; `compact` = first-line append dropped due to navigation cost; `flattened` = folded or degraded to paragraph groups. `folded_below_level` gives the default fold line and `children_count` counts direct children omitted by folding (expand via `smart_read_section(section_line=..., depth=1)`). Exception: if `section` would cap a parent's direct-child list, all direct children remain visible in the outline regardless of depth.
- First-window notices explain row format; continuation windows omit it. Exceeding 40 KB or 2000 physical lines sets `truncated=true` with `next_outline_from_line` and `remaining_entries`.
- `file_meta` returns path, format, lowercase decoded `encoding` (`utf-8` for UTF-8), `size_bytes`, `char_count`, and `line_count`. `frontmatter` always returns scalar `fields` (each value capped at 200 Unicode code points with `...(omitted N code points)`, keys capped at 120 code points, total `fields` JSON capped at 4096 UTF-8 bytes; when trimmed, optional `fields_omitted_chars` reports total omitted value code points and `fields_omitted_count` reports omitted fields) and omits `raw` by default (`raw_omitted_chars` reports omitted UTF-16 length); absent frontmatter leaves `payload.frontmatter` undefined. `structure_quality` is experimental and off by default. Heading-less documents return `structure_level: "paragraphs"` with `(Paragraph group N)` pseudo-titles.
- `reading_guide`: on the first window, prints the break-even section count `k* = floor(N×D / (D + N×E))` (`N` = section count, `D` = `file_meta.size_bytes`, `E` = 1500 bytes fixed per-call overhead; minimum 1), indicating when whole-file reading is cheaper. Decision order: `none` → `paragraphs` → `k* < 8` (recommend built-in reader) → locator-oriented guidance. Continuation windows keep only continue guidance; the final window emits an empty string.

### 3.3 `smart_read_section`

| Parameter | Rule |
| :--- | :--- |
| `path`, `doc_version` | Both required. `doc_version` is the previous response's real stamp, or exactly `"unverified"` to skip comparison and read the current file. Response returns the real stamp. Omission, empty string, and `null` are rejected |
| `heading` / `section_line` | At least one; when provided, `heading` is 1–2500 Unicode code points. For longer source titles, copy the outline's truncated form or use `section_line`; when both are given, `heading` locates and `section_line` verifies |
| `depth` | Optional, 0–6, default 0; expands that many levels of child sections within total budget |
| `content_offset` | Optional, default 0; resume with the previous response's `next_content_offset` (UTF-16 code-unit offset in `content`) |
| `start_from_line` | Optional; start delivery at the beginning of the paragraph containing that source line, omitting content before it |

- `heading` > 2500 Unicode code points is a usage error (`-32602`).
- `heading` matching tries whole-row copy → title-only → truncated-title prefix; only after all three fail are self-printed `[tags]`, `{start-end children size}` tails, and duplicate ordinals ` (n)` stripped and the first three passes re-run. Verbatim collisions win before stripping; multiple matches disambiguate by strictly-nearest `section_line` or return candidates.
- Same stamp with disagreeing coordinates reads at the current location and reports the new range in `notices`; missing sections return an in-band `error` with copyable coordinates. A `section_line` before the first heading returns that preamble verbatim with `section_path: null`.
- When both `content_offset` and `start_from_line` are supplied, `content_offset` wins. `start_from_line` inside a child section still returns the current parent section from its start while giving the child's locator in `notices` / hints; outside the section fails as a business failure; starting mid-section notes omitted leading content.
- `truncated=true` always provides `next_content_offset`; at end-of-section the cursor is `null`.
- Main payload fields: `content`, `content_bytes` (delivered now), `direct_bytes` (this section's own content at `depth=0`), `subtree_bytes` (full subtree), `line_range`, `section_path`, `children`, `breadcrumb`. `children[].omitted=true` means the child's body was not delivered in full — either omitted or partially truncated (not that it is absent).
- `children` is a document-order prefix capped at 50 entries, 12000 Unicode code points, and 36000 UTF-8 bytes for `JSON.stringify(children)`, whichever stops first. `children_total` and `children_truncated` are always returned; on truncation, `children_outline_from_line` is the parent start line with a copyable outline hint. Content truncation and child-list truncation are independent.
- `paragraph_map` appears only when content is truncated, the section has no real subsections (flat), is not a degraded paragraph group, and has at least one candidate paragraph ≥ 40 UTF-8 bytes. Shape: `{ total_paragraphs, sampled, paragraphs: [{ start_line, size_bytes, clue }] }`, up to 20 entries (evenly sampled preserving first and last), self-capped at 2048 UTF-8 bytes. In each `clue`, the prefix before any ellipsis is a verbatim snippet (≤ 20 code points: bold phrase, link text, first sentence, or top word), appending `…（省 N 字）` when truncated (so the full `clue` string can exceed 20 code points); jump via `start_from_line`.
- `breadcrumb.parent/prev/next` are `{line, upto, title}` (`line` goes into `section_line`, `upto` is navigation-only, `title` is hashless); `siblings_total` gives sibling count.
- Title truncation rulers: 2000 code points for outline/search anchor titles; 200 code points per `children[].title`, breadcrumb title, and `section_path` component (2000 code points total for `section_path`). `section_id` is internal-only and never sent on the wire.

### 3.4 `smart_read_search`

| Parameter | Rule |
| :--- | :--- |
| `path`, `query` | Both required; query is 1–1000 Unicode code points, case-insensitive by default |
| `limit` | Optional, default 20, maximum 100 (higher values are clamped) |
| `context` | Optional, default 0; N lines before and after each hit, up to 50 |
| `case_sensitive` | Optional boolean, default `false`; when `true`, terms match exact case only and English fuzzy fallback is disabled |
| `rank` | Optional `"bm25"` (default) or `"structure"`; `structure` adds a structural bonus in term mode and orders regex hits by section depth. Invalid values are rejected |

- **Query syntax** (inside `query`; plain queries behave unchanged):
  - `-term` **excludes** any line containing the term.
  - `+term` **requires** the term; prefixing every term with `+` returns only lines containing all of them.
  - `title:term` / `body:term` / `tag:term` **field-limits** matching to frontmatter (`tag`), anchorable heading first lines (`title`), or everything else (`body`). Combinable as `-title:term` / `+body:term`.
  - Escape literal sigils with backslash (`\-`, `\+`, `\:`) or wrap tokens in double quotes (quoted text is still tokenized normally; no phrase adjacency matching). `http://x` is treated as a plain term.
  - Invalid syntax (`field:`, `+field:`, or `-field:` followed by nothing, or all terms excluded) returns `-32602`. A standalone `+` or `-` token is treated as an ordinary separator (no error, no constraint).
- **Regex mode (`/pattern/flags`)**: trimmed queries of the form `/…/flags` switch to JS `RegExp` (flags `i m s u`; `g`/`y` ignored), tested per line (never cross-line). Best-effort static guards reject patterns > 200 code points, empty patterns, nested quantifiers, quantified alternations, and syntax errors (`-32602`). Guards cannot guarantee blocking every catastrophic-backtracking pattern; do not pass untrusted patterns.
- **`rank`**: default `"bm25"`; `"structure"` boosts heading and tag hits (shallower headings receive a larger bonus) in term mode, and sorts regex hits by section depth then line number. Affects ordering only.
- **Retrieval layers**: scoped to the single file at `path`. BM25 main layer runs first; English spelling-variant fuzzy fallback runs only on zero hits across the document (no CJK expansion, no layer mixing). No synonym rewriting or vector recall.
- **`case_sensitive`**: exact-case matching with fuzzy fallback disabled; CJK results are identical in both modes.
- **Budgets and focus**: `total_hits` is whole-document count; `shown_hits` is delivered count, gated by both `limit` and 40 KB whole-response size. Long lines focus around matches (`…` / `…[+N matches]…`). `context_delivered` always reports requested lines, delivered lines, and whether trimming occurred. Zero hits is a successful empty list.

### 3.5 Refusal and Degradation Paths

- Non-Markdown extensions, binary magic numbers, oversized files, allowlist violations, and missing/unreadable files return business failure responses (`structure_level: "none"` when unreadable).
- Heading-less documents group by paragraph (`structure_level: "paragraphs"`); empty files set `structure_level: "none"` and `structure_level_reason: "Empty file; no readable content"` (not an `error` on `outline`/`search`: `outline` succeeds with an empty outline, `search` returns 0 hits with CLI exit code 1, and only `section` returns an in-band `error`).
- Unparseable config files or invalid security fields (`allowedDirs`, `maxFileSizeBytes`) fail closed; mistyped convenience fields fall back to defaults with stderr notices.

---

## 4. Limits, Encoding, and Configuration

<a id="budgets-and-limits"></a>
### 4.1 Hard Limits & Default Boundaries (v1)

- `.md` / `.markdown` only; binaries, PDFs, and ZIPs renamed to `.md` are rejected by magic-number sniffing.
- Single file ≤ **2 MiB** by default (checked via `stat` before reading into memory; configurable via `maxFileSizeBytes` as a positive integer — a security field whose invalid values fail closed and refuse reads).
- Zero network, no document writes or on-disk parse cache: parse cache is in-memory only and cleared on restart (optional metadata-only telemetry in §4.3 is disabled by default).

### 4.2 Default Budgets and Cache

The source of truth is `src/config.ts`:

| Behaviour | Gate |
| :--- | :--- |
| Outline window size | Whole response ≤ 40 KB and outline ≤ 2000 physical lines, whichever stops first |
| Skeleton folding threshold | Beyond 80 entries → first 2 levels by default; parents whose `section` child list would be capped keep all direct children |
| Direct children per `section` | Document-order prefix: ≤ 50 entries, ≤ 12000 code points, ≤ 36000 UTF-8 bytes, whichever stops first |
| Per-section content budget | 18000 UTF-8 bytes or 6000 code points (whichever hits first); `depth` expansion total 48000 bytes or 16000 code points (bounded by 40 KB whole response) |
| Search hits | Default 20, max 100, and whole response ≤ 40 KB, whichever stops first; `context` max 50 |
| Parse cache | 5-minute TTL + 64 MiB byte cap; sole shared process state |

<a id="config-and-encoding"></a>
### 4.3 User Config File: `~/.smartread/config.json`

Security boundaries and convenience switches use a config file rather than environment variables:

```json
{
  "allowedDirs": ["/path/to/docs", "/path/to/projects"],
  "maxFileSizeBytes": 524288,
  "telemetry": { "enabled": true },
  "outlineFirstLineEnabled": true,
  "outlineFirstLineChars": 40,
  "tagTokenizer": "icu",
  "encodingDetector": "off"
}
```

- **No config file = all paths allowed**.
- **Unreadable or invalid config file (or invalid security fields `allowedDirs` / `maxFileSizeBytes`) = refuse all reads** (fail-closed).
- Paths resolve `realpath` before matching so symlinks cannot escape; Windows case and slash direction are normalized.
- `allowedDirs` expands `~` (`~/docs`, `~\docs`, `~`), not `~user`, `$HOME`, or `%USERPROFILE%`. Expansion is a shorthand only and does not confine paths to the home directory.
- Invalid convenience fields (`telemetry`, `structureQuality`, `outlineFirstLineEnabled`, `outlineFirstLineChars`, `tagTokenizer`, `encodingDetector`) fall back to defaults with a startup stderr notice. `telemetry` and `structureQuality` require object form `{ "enabled": true }`.
- `tagTokenizer` (default `icu`): `icu` uses Node's built-in `Intl.Segmenter`; `jieba` probes for `@node-rs/jieba` from SmartRead's package installation or `~/.smartread` (not arbitrary `cwd`; not bundled, falls back to `icu` with notice); `auto` uses it when present and falls back silently.
- `encodingDetector` (default `off`): `off` never loads a detector (non-UTF-8 falls back to GB18030); `chardet` probes for `chardet` from SmartRead's package installation or `~/.smartread` (not arbitrary `cwd`; not bundled, falls back to GB18030 with notice); `auto` uses it when present and falls back silently.
- With telemetry enabled, daily metadata-only logs (never document content) write to `~/.smartread/metrics/YYYYMMDD.jsonl`. Run `pnpm run analyze:metrics [days=7]` for a summary report.

### 4.4 Encoding Support

Bytes decode in a fixed zero-dependency order:

1. **BOM first**: `EF BB BF` → UTF-8, `FF FE` → UTF-16LE, `FE FF` → UTF-16BE (BOM stripped). BOM sniffing runs before binary sniffing so UTF-16 files are not misclassified as binary.
2. **No BOM**: strict UTF-8 decoding (no notice on valid UTF-8).
3. **Invalid UTF-8**: decoded as **GB18030** by default (superset of GBK), with an English notice naming the encoding.
4. **Optional legacy detection**: install `chardet` and set `"encodingDetector": "auto"` (or `"chardet"`) for Big5 / Shift-JIS. Accepted only when in the known set with confidence ≥ 0.6; otherwise falls back to GB18030.
5. **Undecodable / UTF-32**: files that are neither UTF-8 nor GB18030 fail cleanly without garbled text; UTF-32 BOMs (`FF FE 00 00` / `00 00 FE FF`) are rejected explicitly.

All three tools emit the encoding notice via `notices`, and `smart_read_outline` exposes lowercase `payload.file_meta.encoding`.

### 4.5 Experimental Switches

- **First body line in outline (`outlineFirstLineEnabled`, off by default)**: appends one extra line after each leaf section (`children_count === 0`) and degraded paragraph group showing the first 40 characters (tunable via `outlineFirstLineChars`) and its source line number. Parent sections with children are skipped.
- **Structure quality score (`structureQuality: { "enabled": true }`, off by default)**: attaches `structure_quality` (four weighted text metrics and a sampling hint) to outline responses. Kept experimental because cross-language invariance testing showed systematic score depression on CJK and mixed CJK/English documents; folding no longer depends on it.

---

## 5. Out of Scope in v1

- **Semantic / synonym retrieval**: v1 uses BM25, CJK bigram/unigram indexing, and English edit-distance fallback. Synonym recall is deferred to v2.
- **Local embedding models**: excluded from v1 to avoid bundle size, cross-platform CI, and cold-search latency costs.
- **Non-Markdown formats**: Markdown only.
- **Write-back / editing**: read-only by design.

---

<a id="benchmarks"></a>
## 6. Benchmarks & Measured Savings

SmartRead measures exact UTF-8 bytes rather than model-dependent token estimates. §6.1 reports deterministic benchmarks reproducible directly inside this repository; §6.2 cites historical evaluation records measured on 3 out-of-repo real documents (summary numbers archived in the linked IMPL doc; raw JSON runs under `bench/out/` are gitignored and not committed).

### 6.1 Synthetic Corpus (`pnpm run bench:gen && pnpm run bench:perf`)

Deterministic byte figures measured on `scale=1` corpus via `bench/measure-perf.ts`:

| Corpus (`bench/corpus/`) | Full File (UTF-8 B) | SmartRead Output (UTF-8 B) | Share of Full File | Notes |
| :--- | ---: | ---: | ---: | :--- |
| `structured-chapters.md` (1,040 sections) | 1,239,972 | 9,339 (outline text) / 11,446 (full MCP `JSON.stringify(envelope)`) | 0.75% / 0.92% | 240-entry folded skeleton delivered in 1 window |
| `flat-prose.md` (600 heading-less paragraphs) | 154,820 | 715 (degraded outline text) | 0.46% | Degraded to 19 paragraph groups in 1 window |
| `wide-siblings.md` (1 root + 300 sibling sections; 301 total) | — | 490 (single section payload) | — | Constant 4-field breadcrumb (`siblings_total=299` for target section); 1-window outline |

### 6.2 Historical Real-Document 3-Way Evaluation (`bench/eval/run.ts --corpus-root=<dir>`)

Historical record archived in [docs/tech/impl/20261103_IMPL_批C真实任务评测台.md](tech/impl/20261103_IMPL_批C真实任务评测台.md) (2026-11-03 @ `3bc8b4b`, 3 out-of-repo real documents / 9 QA tasks, default `outlineFirstLineEnabled=false`; re-running requires `--corpus-root=<local-corpus-dir>` containing the 3 documents referenced in `bench/eval/cases.json`, and `bench/eval/cold-start.ts` additionally requires a local Claude CLI):

| Strategy | Common Total Bytes | Full MCP Bytes (incl. `tools/list` + `instructions`) | Avg Rounds | Evidence Hit (Deterministic Offline) |
| :--- | ---: | ---: | ---: | ---: |
| `full` (whole-file read) | 401,084 | — | 1.00 | 9/9 |
| `atomic` (line search + fixed line window) | 71,415 | — | 2.00 | 7/9 |
| `smartread` (default `outlineFirstLineEnabled=false`) | 103,597 (−74.2% vs `full`) | 195,694 (−51.2% vs `full`) | 2.22 | 7/9 |

- In live cold-start Claude Code runs (`bench/eval/cold-start.ts`, MCP-only, 1 attempt per case) on the same 9 real QA tasks: **9/9** valid first tool calls, **8/8** first-section evidence hits (1 task answered directly via `smart_read_search`), and **9/9** correct final answers.
- Note on fixed overhead: the `195,694` B figure counts per-run `tools/list` + `instructions` schema bytes for each isolated single-question run. In multi-turn MCP sessions that schema is paid once at handshake; using the CLI Agent Skill (`npx skills add metal-huang/smart-read`) avoids permanent MCP schema overhead altogether.
- Field-scoped search (`docs/cr/20261121_CR_五项改进效果对抗审查.md`, 2026-11-21 @ `b916db8`, 134 KB / 1,663-line real document): `title:` scoping reduced hits from `308 → 3` and response size from `23,755 B → 810 B` (deterministic noise/byte reduction; round-count reduction was not observed in A/B agent trials).

---

<a id="design-docs"></a>
## 7. Design Docs and Development

Design records live in the source repository (not published in the npm tarball):

- [docs/tech/DECISIONS.md](tech/DECISIONS.md) — ruling ledger: subject, design source, implementation record, and current status
- [docs/tech/内部审查索引.md](tech/内部审查索引.md) — internal review index
- [docs/prd/20260914_PRD_结构感知渐进式文档阅读.md](prd/20260914_PRD_结构感知渐进式文档阅读.md) — product requirements, contract, and acceptance criteria
- `docs/design/` — milestone design rulings
- `docs/tech/impl/` — per-batch implementation notes, calibrations, and pitfalls
- [AGENTS.md](../AGENTS.md) — repository collaboration rules

**Local development and checks**:

```bash
pnpm install --frozen-lockfile
pnpm run build                 # required after editing src/ (runtime executes dist/cli.js and dist/index.js)
pnpm run dev                   # start stdio MCP process directly
pnpm run check:fast            # fast core checks
pnpm run check                 # full default gate (always runs deterministic perf guards; unlike --staged)
node gate/check.mjs --staged   # exact .husky/pre-commit command (docs-only fast path & staged formatting)
pnpm run check:full            # adds build, knip, and full perf guard
pnpm run bench:gen && pnpm run bench:perf   # generate corpus and run benchmarks
```
