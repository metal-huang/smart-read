# Security Policy

## Scope & Guardrails

`smart-read` is a local, read-only progressive Markdown reader serving both CLI and MCP stdio.

- **No network & no disk writes**: runtime source enforces static lint guardrails (`smart-read/no-network`, `smart-read/no-exec`); outputs are written to stdout only.
- **File boundaries**: restricts input to `.md` / `.markdown` (with magic-number sniffing rejecting disguised binaries), enforces a 2 MiB file ceiling before reading, and supports fail-closed `allowedDirs` in `~/.smartread/config.json`.
- **Regex safety**: `/pattern/flags` search applies static catastrophic-backtracking guards before matching.

## Supported Versions

Only the latest published minor/patch release on npm (`latest`) receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as `allowedDirs` path-traversal bypasses, ReDoS bypasses, or magic-number sniffing bypasses).

Report privately via [GitHub Security Advisories](https://github.com/metal-huang/smart-read/security/advisories/new) with version, minimal reproduction, and expected vs. actual behavior. We aim to respond within 72 hours.
