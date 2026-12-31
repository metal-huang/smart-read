/**
 * Build production ESM bundles with code splitting:
 * - `dist/index.js`: standalone stdio MCP server entry (`node dist/index.js`)
 * - `dist/cli.js`: unified CLI binary (`smart-read` + `smart-read serve`)
 * - `dist/chunks/*.js`: shared runtime chunks deduplicated across both entries
 *
 * All runtime dependencies are bundled; `@node-rs/jieba` and `chardet` stay
 * external because they are optional and resolved dynamically at runtime.
 * Type checking runs separately via `tsc -p tsconfig.typecheck.json`.
 */
import { readFileSync, rmSync } from "node:fs";
import { build } from "esbuild";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// Remove stale dist artifacts before rebuilding so old chunks never leak into the tarball.
rmSync("dist", { recursive: true, force: true });

await build({
  // Use { in, out } so src/cli/index.ts outputs directly to dist/cli.js (matching package.json bin).
  entryPoints: [
    { in: "src/index.ts", out: "index" },
    { in: "src/cli/index.ts", out: "cli" },
  ],
  bundle: true,
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  platform: "node",
  format: "esm",
  target: "node20",
  outdir: "dist",
  sourcemap: true,
  minify: false,
  define: {
    __SMART_READ_VERSION__: JSON.stringify(pkg.version),
  },
  // Omit banner shebang: both entry source files already carry a single #!/usr/bin/env node line,
  // which esbuild preserves verbatim. Adding a banner would emit duplicate shebangs.
  external: ["@node-rs/jieba", "@node-rs/jieba/*", "chardet"],
  logLevel: "info",
});
