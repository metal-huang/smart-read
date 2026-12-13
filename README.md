# SmartRead

[![CI](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml/badge.svg)](https://github.com/metal-huang/smart-read/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/smart-read)](https://www.npmjs.com/package/smart-read)
[![node](https://img.shields.io/node/v/smart-read)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/smart-read)](https://github.com/metal-huang/smart-read/blob/main/LICENSE)

[中文](https://github.com/metal-huang/smart-read/blob/main/README.zh-CN.md) · English

A **structure-aware, progressive document reading tool** (CLI + MCP server): hand it a document, get an outline; pick one row, get that one section. It runs the opposite of RAG — nothing is chunked and stored at write time; the document is cut **at read time** along its own structure. So there is no vector store, no network call, no on-disk cache (the parse cache lives in memory only). What ships is bundled with zero runtime dependencies, so installing it does not unfold a dependency tree on your machine.

Each response delivers only what is needed right now — an outline window, one section, one hit list. Content budgets gate on **both UTF-8 bytes and Unicode codepoints (whichever is hit first)**, while whole-response budgets stay byte-only (40 KB); sizes and truncation use real cursors, never estimated tokens.

```
smart_read_outline ──outline (one row per section)──▶ you pick a row
        ▲                                      │
        │                        copy that row back: title + tail {start-end}
    continue cursor (also a line number)                ▼
                                          smart_read_section ──▶ only that section
```

> **Drilling down means copying the outline row.** You need `heading` (the title text on that row) and/or `section_line` (the start line from the row's `{start-end}` tail) — **at least one of them** — plus the `doc_version` stamp returned in the previous response; **echoing it back is the concurrency check**. If you have no stamp, section accepts exactly `"unverified"`: it reads the file now on disk and returns the real stamp. Omitting the field is still rejected. The `upto` parameter is gone: the end line is still printed in the tail and the breadcrumb for navigation, but it is not an input. Within the same stamp, coordinates that do not line up are not refused — `notices` tells you where the section actually is now. **When a real stamp does not match the current version the call fails outright**; re-fetch the outline for a fresh stamp.

---

## 1. Wire it up (three minutes)

**Node ≥ 20.** One command — `smart-read` — handles both CLI reading and the MCP stdio server (`smart-read serve`).

**Claude Code (one command via `npx`)**

```bash
claude mcp add smartread --scope user -- npx -y smart-read serve
```

**Generic MCP config (`.mcp.json` / Claude Desktop and equivalents)**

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

**Or install globally for both CLI and MCP:**

```bash
npm install -g smart-read
smart-read docs/guide.md        # CLI outline
smart-read serve                # MCP server over stdio
```

**From a local clone**: `npm install && npm run build`, then point your MCP client to `node "<repo>/dist/cli.js" serve` (or `node "<repo>/dist/index.js"`). Replace `<repo>` with the absolute path of your clone (Windows example: `C:/path/to/smart-read`, macOS/Linux example: `/path/to/smart-read`). `/mcp` in a session should show `smartread` connected with three tools; if not, restart the client once.

**Trying it inside this repo only**: `npm run dev` starts a stdio process, or call the handler directly with `npx tsx` (see the usage in `bench/measure-perf.ts`). After editing `src/` you **must run `npm run build`** — the command runs `dist/cli.js` / `dist/index.js`, and the pre-commit hook will not build for you.

**The default reading order is outline first for large or multi-section Markdown**: for multi-section or large `.md`/`.markdown` files (typically > 200 lines or > 8 KB), fetch the outline first and drill down as needed, or go straight to search when you know what you are looking for. **Use the built-in file reader directly** when the file is short (< ~200 lines / < 8 KB), non-Markdown, or the task genuinely needs the verbatim full text (full translation, line-by-line proofreading, byte-level auditing). Server instructions and tool descriptions express a default preference; they do not override explicit user instructions.

**Recommended usage — choose who does the reading:**

- **Digesting a large document in one pass:** delegate progressive reading to a separate sub-session or subagent. Explicitly name `smart_read_outline`, `smart_read_section`, and `smart_read_search` in its task brief, and require the final report to include verbatim source quotations with real source line numbers. The main session receives only the final report, not the intermediate reading output.
- **Interactive discussion:** read progressively in the main session with the same three tools, letting each follow-up question steer the next outline, section, or search call.

### 1.1 The same three actions from a terminal (`smart-read`)

The same **`smart-read`** binary serves both humans/scripts (CLI) and agents (`smart-read serve` over stdio). Both drive the same parsing and rendering code, so the same file and the same section give the same bytes.

```bash
smart-read file.md                     # document map (outline), no body text
smart-read file.md "Section Name"      # read that section by heading
smart-read file.md --line 120          # read the section containing line 120
smart-read file.md --search "query"    # search, one hit per line
smart-read file.md "Section Name" > out.md   # save to a file via shell redirection
```

**Using the CLI from an AI coding agent without MCP?** Install the companion [Agent Skill (`skills/smart-read/SKILL.md`)](https://github.com/metal-huang/smart-read/blob/main/skills/smart-read/SKILL.md) so your agent knows when and how to invoke `smart-read` over shell with zero permanent MCP schema overhead:

```bash
npx skills add metal-huang/smart-read
```

| CLI | MCP tool |
| :--- | :--- |
| no action argument | `smart_read_outline` |
| a heading, or `--line` | `smart_read_section` |
| `--search` | `smart_read_search` |

Parameter names follow the MCP inputs: `--depth`, `--content-offset`, `--start-from-line` (section); `--context`, `--limit`, `--rank bm25|structure` (search); and `--include-hints` (outline; forwarded to the same handler, though hints themselves are not printed to stdout — the CLI prints only the outline text).

**Output is plain text, not JSON.** The CLI strips the JSON envelope and prints the same text the MCP payload carries — outline rows keep their `{start-end children size}` trailer and `[tags]`, section output is the section body verbatim, and search output is the hit list as-is. No `structure_level`, `doc_version`, `payload_bytes`, hints or notices appear on stdout; those exist so one MCP response can express success, concurrency and degradation at once, whereas the CLI expresses the same things through the exit code and stderr. There is no `--json` mode — use MCP when you need structured fields.

**Exit codes:** `0` success (including normal degradation such as a document with no headings), `1` not found (no such section, no search hits, line outside every section), `2` usage or environment error (bad arguments, missing or unreadable file). Diagnostics go to stderr only, so stdout stays pipeable into `head`, `grep`, `sed` or `wc`.

**The CLI is read-only: it writes nothing to disk.** Output goes to stdout and diagnostics to stderr; to keep the result, redirect it yourself with the shell (`smart-read docs/a.md "Setup" > out.md`). There is no `-o` option (2026-11-16) — passing one is an unknown option and exits `2`. Redirection is the caller's job, which keeps the CLI free of any write path and any way to clobber the document it is reading.

---

## 2. What a call and a response look like

Below are excerpts shaped by the current response contract. `doc_version`, `payload_bytes`, line numbers and hit counts vary per document; do not copy their literal values.

**1) Outline first:** `smart_read_outline({ path: "docs/prd/....md" })`

```jsonc
{
  "doc_version": "0cf1b7351f09",           // version stamp; echoed back by every response, required when drilling down
  "structure_level": "full",   // how much structure was extracted: full=usable section tree / paragraphs=no headings, grouped by paragraph / none=no structure at all
  "payload_bytes": 1820,                    // UTF-8 bytes of JSON.stringify(payload) only, not the whole envelope and not the file
  "payload": {
    "file_meta": { "path": "D:/repo/docs/prd.md", "format": "markdown", "encoding": "utf-8", "size_bytes": 62345, "char_count": 20345, "line_count": 410 },
    "frontmatter": {
      "fields": { "title": "PRD: SmartRead MCP", "draft": "false" },
      "raw_omitted_chars": 412   // default: raw is omitted; this equals the full head length. Pass frontmatter_raw=true to receive raw (capped at 4000 chars)
    },
    "structure": {
      "total_sections": 30, "max_depth": 3,
      "truncated": false, "next_outline_from_line": null, "remaining_entries": 0,
      "presentation": { "form": "tree", "folded_below_level": null, "encoding": "markdown" },
      "outline": "# PRD: SmartRead MCP — structure-aware progressive document reading for agents {1-410 8 28200} [decisions, v1, headings, outline, line-numbers]\n## Part 1: Background {9-81 5 3200} [background, motivation]\n### 1.1 The problem {11-22 0 366} [problem, paradigm, reading, full-text, three]"
    },
    // structure_quality is not returned by default (experimental, off since 2026-10-16). Enable it in the config file, see §4.
    // When enabled it looks like: { "score": 0.47, "strategy_hint": "...", "metrics": { "heading_density": 1.24, ... } }
  },
  // next_actions_hint: only functional hints appear by default (continuation cursor when truncated,
  // frontmatter retrieval, fold expansion); the fixed teaching samples are omitted. Pass include_hints=true
  // to append copyable examples such as:
  //   "smart_read_section(section_line=1, depth=0, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")",
  //   "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"
  "notices": ["Outline format: each row is `title {start-end children_count size_bytes}`, optionally followed by `[tags]`; start/end are one-based source lines, and size_bytes is UTF-8 bytes"]
}
```

**How to read an outline row** (this is the only syntax you need to learn; one row per section):

```
### 1.1 The problem {11-22 0 366} [problem, paradigm, reading, full-text, three]
└──────── title, verbatim equal to that line in the source ────────┘└start-end┘ │ │    └ subtree size (UTF-8 bytes, printed as-is)
                                          │ └ child count: 0 = leaf; >0 = deeper levels not expanded
                                          └ start line = the drill-down handle (the title text on the same row works too)
[..] after the tail = supplementary clue words (tags) for that section: top 5, by term frequency, ≤20 chars each, only words in the body that the title does not already cover
(use tags to judge what else a section covers and whether to drill in; a section with no tags has its content essentially covered by its title, so nothing is printed)
```

- **Duplicate titles get a display ordinal**: when the same heading text appears ≥2 times under the same parent, the 2nd onwards prints ` (n)` after the title; the 1st does not (no gratuitous diff for ordinary documents). A log document with 30 identical sections therefore prints `## Tool: read`, `## Tool: read (2)`, … `## Tool: read (30)`, and any of those rows locates exactly one section. The ordinal is **display only**: the internal `section_id` (no longer on the wire since 2026-11-27), the `title` metadata and the source title used for matching are unchanged; it is self-printed format, so copying a whole row (with tail note and tags) strips it together with the tail before matching. Copying just `## Tool: read` (no ordinal) still returns candidates — the server does not guess.
- **Code words in tags are demoted or dropped**: for each candidate word we count how often it appears inside code (fenced / indented blocks and inline code) versus in the whole section; a ratio ≥ 0.8 makes it a code word (dropped by default). This is **table-free** — the JSON keys `path`/`type`/`description` in a log document disappear automatically, and Python's `args`/`kwargs` or SQL's `select`/`from` behave the same way; words that appear only in prose are unaffected.
- Titles are **not prettified**: closing hashes `## Title ##`, redundant spaces and inline markup are preserved verbatim; setext headings have no hash marks at all — because "this row is byte-for-byte that source line" is worth more than looking tidy. The one exception is an **over-long title**: beyond 2000 code points only the first 2000 are kept, suffixed with `...(over 2000 code points; truncated)`; when truncation actually happens `notices` says so, and the truncated title can still be copied back as `heading`.
- Depth comes from the hash level; we **do not rewrite it by nesting**. `{}` is stripped **from the end of the line backwards**, so a title that literally contains `{5-24 4 2629}` still round-trips intact.

**2) Get that one section:** `smart_read_section({ path: "docs/prd/....md", section_line: 11, doc_version: "<stamp from step 1>" })` — or just copy the title back as `smart_read_section({ path: "docs/prd/....md", heading: "### 1.1 The problem", doc_version: "..." })`. Give at least one of title and line; when both are given the title locates and the line verifies. **Two things to learn here**: the outline row contains no document coordinates, so **`path` is required** — it anchors which document this call reads; **`doc_version` is required too** — it is the stamp saying which version your coordinates came from, returned by outline/search, and echoing it back is all you do. Exactly `"unverified"` is the only way to skip that check and read the current file; the response then returns the real stamp. When a real stamp does not match, the call fails; re-fetch the outline for the current stamp and retry.

The response carries `content` (including the original heading line), `line_range`, `section_path`, `breadcrumb`, a capped `children` prefix and byte statistics. A body larger than the per-section content budget (default **6000 Unicode codepoints or 18000 UTF-8 bytes, whichever is hit first**) is cut at paragraph boundaries with a `next_content_offset`; echo it back to continue. If the child navigation list is capped, `children_outline_from_line` instead leads to outline recovery — the two truncation signals are independent. When a **flat section with no subsections** is truncated, the payload also carries a `paragraph_map` menu (see §3.3): one `{start_line, size_bytes, clue}` per paragraph so you can jump with `start_from_line` instead of paging blindly. Each `clue` is a verbatim snippet from that paragraph (bold phrase, link text, first sentence, or top word) and is **not a summary** — use it only to locate, and read the body to judge what a paragraph says.

**The version stamp and the coordinates are two different things:**

- `doc_version` matches the current version: if `section_line` is merely mistyped or disagrees with the section's current start line, the section is still located by title and read, and `notices` reports the current range.
- `doc_version` does not match the current version: the call fails as a business failure; old coordinates are not re-read. Re-fetch the outline per the hint to get a fresh stamp, then retry. `"Unverified"`, surrounding whitespace, and `"latest"` are ordinary mismatches, not the sentinel.
- `doc_version` is exactly `"unverified"`: section skips the comparison and reads the file now on disk. The response carries the real 12-character stamp, not the sentinel, and `notices` says the caller declared the call unverified. Pass that real stamp back next time. A matching real stamp does not add this notice. Outline continuation still requires the previous window's real stamp, and search still rejects an extra `doc_version`.

A same-stamp coordinate notice looks like:

```text
The supplied coordinate (line 4) does not match this section's current coordinates (the file version is unchanged because doc_version matches the current version): "1.1 The problem" now spans lines 7-9; content was read anyway
```

When several sections share a name and line numbers cannot disambiguate them, it does not guess — it returns the candidates so you can add a line number.

**3) Locate a term inside the document:** `smart_read_search({ path: "docs/prd/....md", query: "reverse RAG", limit: 3 })` — search's job is **locating**, not reading: it returns a grep-style hit list, one `line method: text` per line, ordered by relevance, with an anchor row (`## Title {start-end}`) wherever the owning section changes. Hits that belong to no section are preceded by a region line — `[frontmatter]` when the hit line is inside the frontmatter block, `[preamble]` when it is before the first heading but outside frontmatter. Response excerpt:

```jsonc
{
  "structure_level": "full",   // how much structure was extracted: full / paragraphs / none
  "payload_bytes": 612,                    // UTF-8 bytes of JSON.stringify(payload) only
  "payload": {
    "query": "reverse RAG",
    "total_hits": 8, "shown_hits": 3, "truncated": true,
    "results": "### 1.2 Positioning: reverse RAG {23-41}\n23 exact: ### 1.2 Positioning: reverse RAG\n25 exact: RAG and SmartRead are the same problem in opposite order—...\n27 exact: - **RAG chunks at write time**:...",
    "context_delivered": { "requested": 0, "lines": 0, "trimmed": false }
  },
  "next_actions_hint": ["smart_read_section(section_line=23, path=\"D:/repo/docs/prd.md\", doc_version=\"0cf1b7351f09\")", "smart_read_search(query=\"<keyword or question>\", path=\"D:/repo/docs/prd.md\")"],
  "notices": ["Found 8 hits, but limit=3 returned only the first 3. Raise limit or narrow the query"]
}
```

Retrieval starts with a BM25 main layer (bigrams for Chinese, plus a CJK unigram index); only when the whole document has zero hits does an English edit-distance expansion run — that fallback layer never expands CJK. The `method` on a hit line is not an algorithm name but a line-level verdict: `exact` = the line contains every query term, `partial` = only some, `fuzzy` = an English spelling-variant fallback hit. Main and fallback layers never mix. The hit line number is itself a valid locator — `smart_read_section(path, section_line=23, doc_version=...)` returns that section's body and global position in one call. By default only hit lines are returned; pass `context=N` for N lines before and after each hit (max 50). `limit` maxes out at 100 and can only go down; the 40 KB per-response gate and the hit-count gate stop at whichever comes first. Long hit lines are focused around the match, with omissions shown as `…` or `…[+N matches]…`, explained in `notices` when they occur. Zero hits returns an empty list plus alternative-term suggestions, not an error. Hits with no owning section get no anchor; instead they carry a region label line — `[frontmatter]` for a hit inside the frontmatter block, `[preamble]` for a hit before the first heading but outside frontmatter. A label prints once per contiguous run and again only when the region changes; labels are plain text, never a locator, and never affect ranking. Their hit line numbers are still valid for drilling down — section returns that whole region verbatim (it is not a section, so `section_path` is null).

**4) Documents without structure still get a map** (`structure_level` becomes `paragraphs`, with the reason in `structure_level_reason`):

```jsonc
{ "structure_level": "paragraphs", "structure_level_reason": "No heading structure detected; grouped by paragraphs",
  "payload": { "structure": { "outline": "(Paragraph group 1) {1-9 0 381}\n..." } } }   // excerpt: the rest of the envelope matches the full example above
```

**5) Files that should not be read are refused explicitly, with no content sent** (`payload: null`, as a business response envelope — nothing is thrown at the protocol layer):

```jsonc
{ "structure_level": "none",                                    // nothing was read ⇒ no structure was extracted (the truth)
  "error": "Only Markdown (.md / .markdown) is supported in v1; received extension .json. Convert it to .md or use the native Read/Grep tool" }
```

**To judge a failure, look only for `error`**: `structure_level` reports *how much structure was extracted* and has nothing to do with success or failure — a well-structured document with no matching section returns `structure_level: "full"` plus `error`. Do not read `full` as "this document has no structure" (that misreading is exactly the harm of the old "don't know ⇒ report none" convention).

---

## 3. Full contract for the three tools

### 3.1 Shared rules: paths, version stamps, responses

- `path` is required on all three tools. Prefer absolute paths; a relative path resolves against the client's roots: exactly one root hit reads that file, multiple hits return candidate absolute paths, zero hits return file-not-found plus the roots. When the client has no roots support or the root list is empty it falls back to the server's cwd and states the resolved path in `notices`. Roots are a convenience anchor only; the allowlist still applies to the final path.
- `doc_version` is a CAS version stamp, not a locator. Required for section; required for outline only when continuing with `outline_from_line`; not an input for search, but always returned so a later section call can use it. Any call relying on a stale stamp fails as a business failure. Section also accepts the exact string `"unverified"` when the caller explicitly skips the check: the call reads the file now on disk, returns that file's real 12-character stamp (never the sentinel), and adds a notice. Omitting the field is still rejected. Outline continuation and search do not accept the sentinel.
- A successful response has no `error`; a business failure has `error` and never throws at the protocol layer. Only zod strict validation failures and missing action-specific required parameters go out as `-32602`.
- Top-level `payload_bytes` (renamed from top-level `size_bytes` on 2026-11-12, no alias) is the UTF-8 byte length of `JSON.stringify(payload)` only. It is not the whole envelope and not the file size. `file_meta.size_bytes` is the on-disk byte size (an I/O reference: it varies with the source encoding); `file_meta.char_count` is the Unicode code-point count of the entire decoded document (including frontmatter and line breaks: newlines/CR) and `file_meta.line_count` is the total line count of the entire document — both encoding-independent content measures. Outline rows, `children[].size_bytes`, and section `content_bytes` / `direct_bytes` / `subtree_bytes` / `remaining_bytes` keep their names and are also exact UTF-8 bytes. `next_actions_hint` offers only the next calls that can be copied verbatim from this response; `notices` explains what actually happened in this response — folding, truncation, degradation, path resolution, presentation — and is not a static field dictionary.

### 3.2 `smart_read_outline`

| Parameter | Rule |
| :--- | :--- |
| `path` | Required, target `.md` / `.markdown` file |
| `outline_from_line` | Optional continue cursor, 1-based source line; resume the outline from there |
| `doc_version` | Required when `outline_from_line` is present; echo the stamp from the previous window |
| `frontmatter_raw` | Optional boolean, default `false`. When false, `payload.frontmatter.raw` is omitted and `raw_omitted_chars` equals the full frontmatter length. Set true to also return the verbatim raw text (still capped at 4000 characters) |
| `include_hints` | Optional boolean, default `false`. When false, `next_actions_hint` omits the fixed teaching samples (a `smart_read_section` drill-down example and a `smart_read_search` example); functional hints are always kept and the field is omitted entirely when no hint remains. Set true to append both teaching samples verbatim |

- One row per section: `title {start-end children_count size_bytes}`, optionally followed by `[tags]`. `start/end` are real source line numbers, `children_count` is the number of direct children, `size_bytes` is the UTF-8 byte size of the section's whole subtree printed as-is; tags are supplementary clue words from the body beyond the title.
- **Duplicate-title display ordinal** (2026-11-22): when the same heading text appears ≥2 times under the same parent, the 2nd onwards prints ` (n)`; the 1st does not. Display only — the internal `section_id` (not on the wire since 2026-11-27), `title` and the source title used for matching are unchanged. `heading="Tool: read (2)"` locates exactly the 2nd; `heading="Tool: read"` still returns candidates (no guessing). Documents without duplicate titles keep a byte-for-byte identical outline.
- **Code words in tags** (2026-11-22): a candidate whose share of in-code occurrences (fenced / indented blocks and inline code) over its occurrences in the section reaches 0.8 is treated as a code word (dropped by default; configurable to demote-only). Table-free: JSON keys such as `path`/`type`/`description`, or any language's code keywords, disappear automatically, while words appearing only in prose are unaffected.
- `presentation.form`: `tree` = full tree, nothing folded or slimmed; `compact` = body first-line append dropped because navigation cost got too high; `flattened` = something is folded or the document was degraded to paragraph groups. `folded_below_level` gives the default fold line, and `children_count` expresses direct children omitted by ordinary folding; expand those with `smart_read_section(section_line=..., depth=1)`. Exception: if section would cap a parent's direct-child list, all of those direct children remain in the outline at any depth; descendants are reconsidered per parent rather than expanding the whole subtree. Actual folding notices state this exception.
- The first window's notices explain the row format; continuation windows do not repeat it. When the outline exceeds either the 40 KB whole-response budget or 2000 physical lines, `truncated=true` and `next_outline_from_line` plus `remaining_entries` are returned; echo the cursor and the stamp back to continue.
- `file_meta` gives path, format, the decoded encoding (`encoding`, always present and lowercase — `utf-8` for UTF-8 files), `size_bytes`, `char_count` and `line_count`; `frontmatter` separately gives the document head. It always returns `fields` (top-level scalar key/values). `size_bytes` is the on-disk byte size (an I/O reference: it changes with the source encoding); `char_count` is the number of Unicode code points in the entire decoded document, including frontmatter and line breaks (counted with `for...of`, so one emoji counts as 1, not 2) and is encoding-independent; `line_count` is the total number of lines of the entire document and matches the line coordinate system (the largest valid line number equals `line_count`). By default the verbatim `raw` text is **not** returned to save the fixed outline cost, and `raw_omitted_chars` equals the full raw length — so you can still see how heavy the head is and decide whether to ask for it. Pass `frontmatter_raw=true` to also receive `raw` (still capped at 4000 characters); `raw_omitted_chars` then reports the characters not delivered (`0` when complete), and a copied-back `smart_read_outline(..., frontmatter_raw=true)` hint appears whenever something was omitted. A document without a head leaves `payload.frontmatter` undefined under either setting. `structure_quality` is an **experimental feature, off by default** (2026-10-16): enable it in the config file with `"structureQuality": { "enabled": true }`; once enabled it gives a score (`score`), a strategy hint (`strategy_hint`) and four text metrics. A document without headings returns `structure_level: "paragraphs"` with `(Paragraph group N)` as pseudo-section titles; these are never passed off as real sections.
- `next_actions_hint` carries only copyable next calls. By default the **fixed teaching samples** (a `smart_read_section` drill-down example and a `smart_read_search` example) are **not** appended, so cold starts rely on the tool descriptions and server instructions instead of a repeated per-call sample. Functional hints are always kept: the continuation cursor when truncated, the frontmatter retrieval hint when raw is omitted, and the fold-expansion hint; when none apply, `next_actions_hint` is omitted entirely. Pass `include_hints=true` to append both teaching samples verbatim (2026-11-17).
- `reading_guide` (ruling 34) is a usage verdict for this document, not a restatement of its size: on the first window it prints the **break-even section count** `k* = floor(N×D / (D + N×E))` (`N` = section count, `D` = `file_meta.size_bytes`, `E` = fixed per-call overhead outside the body, 1500 bytes; the result has a floor of 1), and states that beyond that count reading the file whole costs less than reading it section by section. Decision order: no structure (`structure_level=none`) says reading directly is the only option → no headings (`paragraphs`) gives the same criterion in chunks → `k* < 8` recommends the built-in file reader (when the outline is already paginated it says "sections are individually small" instead of "don't page through") → otherwise it gives locator-oriented guidance (search first, then drill into an outline row). The cost criterion is emitted on the first window only; continuation windows keep only the continue hint, and the last window gets an empty string.

### 3.3 `smart_read_section`

| Parameter | Rule |
| :--- | :--- |
| `path`, `doc_version` | Both required. `doc_version` is the previous response's real stamp, or exactly `"unverified"` to skip the check and read the current file. The response returns the real stamp. Omission, an empty string, and `null` are still rejected |
| `heading` / `section_line` | At least one; when provided, `heading` is 1–2500 Unicode code points. For a longer source title, copy the outline's truncated display form or use `section_line`; when both are given the title locates and the line verifies |
| `depth` | Optional, 0–6, default 0; 1/2/… expands that many levels of child sections, bounded by the total budget |
| `content_offset` | Optional, default 0; resume with the previous response's `next_content_offset`, in UTF-16 code units of the `content` string |
| `start_from_line` | Optional; start delivery from the beginning of the paragraph containing that source line, without delivering anything before the section start |

- When provided, `heading` must be non-empty and at most 2500 Unicode code points; 2501 or more is a usage error (`-32602`), not an in-band lookup failure. The error points to the outline's truncated display form or `section_line` for longer source titles.
- `heading` is tried in order: copy the whole row, copy just the title text, truncated-title prefix; only after all three fail are the outline's own `[tags]`, `{start-end children size}` tails and duplicate-title display ordinals ` (n)` stripped and the first three levels re-run. When a real title collides with tail syntax the verbatim match wins first; multiple matches are disambiguated by strictly-nearest `section_line`, and if that fails the candidates are returned rather than guessed. A copied ` (n)` locates by occurrence order (`Tool: read (2)` = the 2nd section with that title).
- Same stamp but disagreeing coordinates: read at the current location and report the new range in `notices`; nothing found: in-band `error` with copyable coordinates. When `section_line` lands in the stray-lines region before the first heading, that whole region is returned verbatim with `section_path` null.
- When both `content_offset` and `start_from_line` are given, the former wins. If `start_from_line` lands inside a child section, `notices` gives the child's locator; if it lands outside this section, the call fails as a business failure; starting mid-section is stated explicitly in `notices` as "content before the section start was not delivered".
- `truncated=true` always comes with `next_content_offset`; at the end the cursor is null, and requesting from the end again does not fabricate content.
- Main payload: `content`, `content_bytes` (delivered this time), `direct_bytes` (all of this section's own direct content — the read target at `depth=0`), `subtree_bytes` (full subtree including all descendants), `line_range`, `section_path`, `children`, `breadcrumb`. `children[].omitted=true` means that child's content was not delivered or not fully delivered this time; it does not mean the child does not exist.
- `children` is a deterministic document-order prefix capped at 50 entries, 12000 Unicode codepoints, and 36000 UTF-8 bytes for `JSON.stringify(children)`, whichever stops first. `children_total` and `children_truncated` are always present; on truncation, `children_outline_from_line` is the parent start line and a copyable `smart_read_outline` hint recovers every direct child through normal outline paging. Otherwise the line is null. Preamble reads return `[]`, 0, false and null. Content `truncated` / `remaining_bytes` / `next_content_offset` remain content-only; simultaneous content and child-list truncation retains both continuation hints.
- `paragraph_map` appears **only** when this section's content is truncated **and it has no real subsections** (a flat section; sections with children navigate via `children` instead, and preamble reads never carry it). Shape: `{ total_paragraphs, sampled, paragraphs: [{ start_line, size_bytes, clue }] }`. `total_paragraphs` counts the section's own paragraphs above a minimum size; at most 20 are delivered — if there are more, they are sampled evenly preserving the first and last, and `sampled` reports the actual count. Each `clue` (≤20 code points, truncated at a word boundary with a visible `…（省 N 字）` marker) is a **verbatim** snippet from that paragraph, chosen in this priority order: a bold phrase, link text, the first sentence, or the paragraph's top word — it is **not a summary**, only a locator; judge a paragraph's content by the body text. The menu is self-capped at 2048 UTF-8 bytes (sampling is reduced until it fits) and counts toward the 40 KB response gate; use `start_line` as `start_from_line` to jump.
- `breadcrumb.parent/prev/next` are all `{line, upto, title}`: `line` can be copied into `section_line`, `upto` is for navigation only and is not an input, `title` is the plain title without ATX hashes. `siblings_total` is the number of siblings.
- Titles are truncated by two different rulers: outline/search anchor titles at 2000 code points; section's `children[].title`, breadcrumb titles and each `section_path` component at 200 code points, with a separate 2000 code point cap on the whole `section_path` chain. Truncation carries a visible English suffix and is explained in `notices` when it happens. **`section_id` was removed from the wire on 2026-11-27** — it is still kept as the internal index key, but no response carries it; if you need such an identifier, build it yourself from the heading chain in the outline.

### 3.4 `smart_read_search`

| Parameter | Rule |
| :--- | :--- |
| `path`, `query` | Both required; query is 1–1000 Unicode code points, case-insensitive by default |
| `limit` | Optional, default 20, maximum 100 (values above 100 are capped) |
| `context` | Optional, default 0; N lines before and after each hit, up to 50 |
| `case_sensitive` | Optional boolean, default `false`; when `true`, a term matches only if the line contains it with the exact same case, and the English spelling-variant fuzzy fallback is disabled |
| `rank` | Optional `"bm25"` (default) or `"structure"`; `structure` adds a structural bonus in term mode and orders regex hits by section depth. Any other value is rejected |

- **Query syntax (2026-11-18)** — no new parameter; the syntax lives in `query`, and a query without these symbols behaves **exactly** as before (byte-for-byte):
  - `-term` **excludes**: drop any line containing the term.
  - `+term` **requires**: the line must contain the term; when every term is `+`, only lines containing all of them are returned (equivalent to an all-terms `exact`, which cures the partial flood on high-frequency words).
  - `title:term` / `body:term` / `tag:term` **field-limits** a term to that region's lines. A line's region is fixed: lines inside the frontmatter block are `tag`, an anchorable heading's first line is `title`, everything else is `body`. Combine as `-title:term` / `+body:term`.
  - Escape a literal sigil with a backslash (`\-`, `\+`, `\:`), or wrap a token in double quotes to disable all sigils. Quoted text is still split by the normal tokenizer — there is **no phrase/adjacency matching**. `http://x` is a plain term, not a `http:` field.
  - Illegal syntax (`+`/`-`/`field:` with nothing after it, a query whose terms are all excluded) returns `-32602` with a teaching message.
- **Regular-expression mode (`/pattern/flags`)** — when the whole trimmed query looks like `/…/flags` it switches to JS `RegExp` (zero new dependencies; flags subset `i m s u`; `g`/`y` are ignored), tested against **each line separately** (never across lines). Guards are a **best-effort static check** that returns `-32602`: pattern length ≤ 200 code points, an empty pattern, nested-quantifier forms such as `(a+)+` / `((a+))+` (quantifier detection propagates up through nested groups), quantified alternations such as `(a|aa)+` / `(a|b|ab)+c`, and compile errors. **These guards do not guarantee catching every catastrophic-backtracking pattern.** JS regex backtracking cannot be interrupted, so an unusual pattern on an extremely long line can still be slow. Treat patterns as semi-trusted input and never pass untrusted patterns; this is a local single-user, self-harm-only risk (a bad pattern can only hang your own process). Prefer a plain query when you do not need a regex.
- **`rank`** defaults to `"bm25"`, which keeps today's ordering byte-for-byte. `"structure"` (opt-in) adds a structural bonus in term mode — hits on heading lines and tag lines rank higher, and shallower headings get a larger bonus (`titleBonus / section depth`) — and, in regex mode, orders hits by section depth (shallow → deep) then by line. It never changes which lines are hits, only their order.
- The search scope is the single document named by `path`. If the BM25 main layer has hits they are returned; only when the whole document has zero hits does the English spelling-variant fuzzy fallback run. CJK gets no fuzzy expansion and the two layers never mix. Keyword and natural-language queries both work, but there is no synonym rewriting or vector semantic recall.
- `case_sensitive` (2026-11-16) defaults to `false`, which keeps today's case-insensitive behaviour byte-for-byte. With `case_sensitive: true`, query terms and hit lines are compared in their original case: a term counts only if the line contains it with the same case, multi-term exact/partial still applies, and the fuzzy fallback is turned off so zero hits return an empty list plus suggestions rather than spelling variants. CJK has no case, so results are identical in both modes. It does not change `context`, `limit`, hit-line focusing, the 40 KB budget, or the `total_hits`/`shown_hits` counts.
- `total_hits` is the true hit count for the whole document; `shown_hits` is how many were delivered this time. The count gate and the 40 KB whole-response gate stop at whichever comes first. When `truncated=true`, `notices` distinguishes whether the limit/count or the byte budget caused it, and does not offer "raise the limit" as universal advice.
- Hit line format is `line method: text`. `exact` means the line contains every query term and can be used for deterministic existence checks; `partial` contains only some; `fuzzy` is an English spelling variant. When non-exact hits are present `notices` explains the three levels; all-exact results do not repeat it.
- Long lines are focused around the match, with omissions as `…`, and `…[+N matches]…` meaning N further matches were omitted from that gap; read the full text with section. `context_delivered` always reports the requested value, the context lines actually delivered, and whether the budget trimmed them.
- Hit line numbers can go straight into `section_line`; stray lines before the first heading are also searchable and drillable. Hits with no owning section are preceded by a region label line (`[frontmatter]` / `[preamble]`, printed once per contiguous run and again when the region changes; the hit line itself keeps the exact `line method: text` format). Zero hits is a successful empty list, not an error.

### 3.5 Refusal and degradation paths

- Non-Markdown extensions, binary magic numbers, oversized files, allowlist violations, missing or unreadable files all go through business failure responses; when nothing was read, `structure_level: "none"`.
- No headings is not a failure: a document that parses but has no section tree is grouped by paragraph and returns `paragraphs` with `structure_level_reason`; an empty file returns `none` with `Empty file; no readable content`.
- When the config file's JSON or field types cannot be interpreted the allowlist fails closed; a convenience field written wrong only falls back to its default with a stderr notice and does not change the reading contract.

---

## 4. Limits and switches

**Hard limits** (design boundaries of v1, not configurable)

- Only `.md` / `.markdown`; binaries, PDFs and ZIPs disguised as `.md` are caught by magic-number sniffing.
- Single file ≤ **2 MiB** (judged by `stat` byte size; an oversized file is refused **without being read into memory**).
- Zero network, zero external storage: parse caches live in process memory and are gone on restart; **there is no session concept** — the server is fully stateless.

**Numbers you will ask about in the default behaviour** (the source of truth is `src/config.ts`; this table only says what governs what)

| Behaviour | Governed by |
| :--- | :--- |
| How much outline one window delivers | Two gates, whichever stops first: **whole response ≤ 40 KB** + **outline ≤ 2000 physical lines** |
| When an outline starts showing only a skeleton | Beyond 80 entries → only the first 2 levels by default; all direct children of a parent whose section list would be capped are the exception, decided per parent |
| Direct children listed by one section | Document-order prefix, **≤ 50 entries**, **≤ 12000 codepoints**, and **≤ 36000 UTF-8 bytes**, whichever stops first; recover through outline when capped |
| Content before one section is cut and continued | **18000 UTF-8 bytes or 6000 codepoints**, whichever is hit first; `depth` expansion total **48000 bytes or 16000 codepoints** (the 40 KB whole-response gate still bounds both) |
| Hits per search | **Default 20, max 100** (`limit` up to 100) and **whole response ≤ 40 KB**, whichever stops first; `context` up to 50 |
| Cache lifetime | Parse cache 5-minute TTL + 64 MiB byte gate; no session concept — the cache is the only shared state in the process |

**User config file: `~/.smartread/config.json`** (security boundary + convenience switches, via file rather than environment variables)

```json
{ "allowedDirs": ["/path/to/docs", "/path/to/projects"], "maxFileSizeBytes": 524288, "telemetry": { "enabled": true }, "outlineFirstLineEnabled": true, "outlineFirstLineChars": 40, "tagTokenizer": "icu", "encodingDetector": "off" }
```

- **No such file = everything allowed** (zero friction for personal use).
- File present but unreadable (JSON syntax error, wrong field type) = **refuse all reads and say why**: the allowlist is a boundary you drew explicitly, and silently failing open is more dangerous than an error.
- Comparison resolves `realpath` first, so symlinks cannot escape; on Windows, case and slash direction are normalized.
- `~` in `allowedDirs` can refer to the home directory: `~/docs`, `~\docs` and `~` itself all expand; `~user`, `$HOME`, `%USERPROFILE%` are neither expanded nor reported (use absolute paths). Expansion is only a convenience — it does not confine paths to your home directory: `~/../etc` is equivalent to writing that absolute path (the config file is itself the trust root).
- Convenience fields (`telemetry` / `structureQuality` / `outlineFirstLineEnabled` / `outlineFirstLineChars` / `tagTokenizer` / `encodingDetector`) only fall back to defaults when they cannot be interpreted; they never affect reading, but at startup each one written wrong is named on stderr. `telemetry` and `structureQuality` must be objects of the form `{ "enabled": true }`; writing `"telemetry": true` is ignored (with a notice).
- `tagTokenizer` (the tokenizer for outline tags, default `icu`): `icu` uses Node's built-in `Intl.Segmenter`, with zero dependencies and zero data files; `jieba` probes for a locally installed `@node-rs/jieba` (**not bundled** — install it in your own project), falls back to `icu` with a startup notice when absent; `auto` uses it when present and silently falls back to `icu` otherwise.
- `encodingDetector` (optional legacy encoding detection, default `off`): `off` never loads a detector, so a non-UTF-8 file falls back to GB18030; `chardet` probes for a locally installed `chardet` (**not bundled** — install it in your own project) and falls back to GB18030 with a startup notice when absent; `auto` uses it when present and silently falls back to GB18030 otherwise.
- With telemetry on, logs land in **`~/.smartread/metrics/YYYYMMDD.jsonl`** (split by day, metadata only, never document content, write failures silent). Read back a weekly trajectory report with `npm run analyze:metrics [days=7]`.

**Encoding support (2026-11-16)**

Reads decode bytes to text in a fixed order, zero-dependency:

- **BOM first**: `EF BB BF` → UTF-8 (BOM stripped); `FF FE` → UTF-16LE (BOM stripped); `FE FF` → UTF-16BE (BOM stripped). BOM sniffing runs before binary sniffing, so a UTF-16 file is no longer rejected as binary just because it contains NUL bytes.
- **No BOM**: strict UTF-8 decode. Valid UTF-8 (with or without BOM) is byte-for-byte identical to before and adds no notice.
- **Not valid UTF-8**: decoded as **GB18030** by default (a superset of GBK, covering common Simplified-Chinese Windows files). Every non-UTF-8 decode adds an English notice naming the encoding used.
- **Optional legacy detection**: for Big5 / Shift-JIS and other legacy encodings, install the optional `chardet` package (not bundled, not a dependency) and set `"encodingDetector": "auto"` (or `"chardet"`). A detected encoding is trusted only when it is in a known set and confidence ≥ 0.6; otherwise decoding falls back to GB18030. When detection is unavailable, the notice tells you to install `chardet` and set `encodingDetector` to `auto`.
- **Neither UTF-8 nor GB18030**: a business failure, never garbled output.
- **UTF-32 rejected**: a file starting with the UTF-32 BOM (`FF FE 00 00` LE or `00 00 FE FF` BE) is refused as an unsupported encoding — only UTF-8 and UTF-16 are supported; save it as UTF-8.

All three tools (`outline` / `section` / `search`) carry the same per-document encoding notice; it travels through the existing `notices` channel. In addition, `smart_read_outline` exposes the decoded encoding as a stable machine-readable field, `payload.file_meta.encoding` (always present, lowercase, `utf-8` for UTF-8 files); `section` and `search` payloads do not add that field.

**Switch: first body line in the outline (off by default)**

When on, each leaf section gets **one extra line** after its outline row giving the section's first sentence (first 40 characters, ellipsis beyond that); the standalone number at the end of that line is **the line number of that sentence itself**:

```
### 1.1 The problem {11-22 0 366}
- Most agents (Claude Code, Cursor, Open Interpr… {13}
```

- Sections with children do not get it (their first line is usually the first child's heading — redundant and useless); **degraded documents' paragraph groups do** — in that kind of outline it is the only clue.
- Its effect on large outlines depends on **whether leaves are visible in the skeleton**: whether the line is appended depends only on whether the section is a leaf (`children_count === 0`), not on whether the outline is folded — a folded skeleton still appends it wherever the visible layer has leaves. The measured zero effect on the structured / wide corpora was a coincidence of that condition (the visible two levels happened to be all parents), not a guarantee of the mechanism; medium documents and degraded prose do change (this repo's PRD went from 30 to 54 rows).
- Why keep such a thing: it is a **hypothesis awaiting validation** — given the same document with and without a first sentence per section, which version makes a reader pick the right section more reliably. The evaluation bench will use it as an independent variable.
- How to enable it: add `"outlineFirstLineEnabled": true` to `~/.smartread/config.json` (a convenience field; a typo only falls back to the default and does not affect reading). Tune the truncation length with `"outlineFirstLineChars": 60` (default 40).

**Switch: structure quality score (experimental, off by default)**

The `structure_quality` field in outline responses (a weighted total of four text metrics plus a sampling hint) **is not returned by default**. It is currently an experimental side-channel observation: a language-invariance check (same content, Chinese and English direct translations) shows the four metrics systematically depress scores for Chinese and mixed Chinese/English documents, so until the calibration is redone it is not used for any behaviour (scoring no longer triggers outline folding; folding depends only on outline size). To observe it, add `"structureQuality": { "enabled": true }` to `~/.smartread/config.json` (a convenience field; a typo only falls back to the default and does not affect reading).

The scorer itself **is not going to be removed** — this is an experimental switch, not a feature deletion; the calibration direction is clear (eliminating the systematic depression on CJK), and it can be switched on by default once fixed.

---

## 5. What v1 does not do

- **Semantic retrieval (synonym recall)**: v1 goes with a BM25 main layer, CJK bigram/unigram index and an English edit-distance fallback. Edit distance only covers English spelling variants and cannot cover rewrites like "authentication" → "login"; that recall is left to v2, and only with evaluation data behind it.
- **Local semantic model**: not doing it. Bundle size, triple-platform CI, first-search latency and blocking are four costs left to v2.
- **More formats**: Markdown only. Binaries, PDFs and ZIPs are caught by magic-number sniffing even when renamed to `.md`.
- **Write-back / editing**: read-only. All writing and editing goes to native tools.

---

## 6. Want to dig into "why designed this way"

The design trade-offs and decision history all live in in-repo docs (**not published with the npm package** — `files` ships only `dist` and README, with `LICENSE` added unconditionally by npm; see the source repo):

- `docs/tech/DECISIONS.md` — **ruling ledger**: subject, design source, implementation record and current status for each ruling (including which were overturned)
- `docs/tech/内部审查索引.md` — internal review index: maps every "internal review 『…』" reference in the docs to its landing document
- `docs/prd/20260914_PRD_结构感知渐进式文档阅读.md` — interface contract and acceptance criteria
- `docs/design/` — design rulings per milestone (token economy and structural fidelity, section locator overhaul, response envelope split, and more)
- `docs/tech/impl/` — implementation record per batch: calibration values and pitfalls (volatile numbers live only here, with their measurement date)
- `docs/tech/` — competitor research and the boundary versus general-purpose tools
- `AGENTS.md` — hard collaboration constraints

**Development**: `npm run check` (default tier: dirty-tree / dependency / lint-vs-baseline / duplicate-code / format / types / full test suite + deterministic perf guards), `check:fast` (seconds only), `check:full` (adds build, knip, full perf guard). You do not have to run it before committing — `.husky/pre-commit` runs the default tier, and a red commit does not go through. Measurement bench: `npm run bench:gen && npm run bench:perf`, assertions with `npm run check:perf`.

---

## 7. License

MIT, see `LICENSE`. Reason for choosing it: it matches the dependency stack — `unified` / `remark-*` / `zod` are all MIT — and ecosystem propagation comes first.
