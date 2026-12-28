# Carto Architecture

Graph queries share `CompiledGraph::build` and `query`. The snapshot cache reuses compiled profiles by snapshot ID. Module reports and cycles operate on imports directly.

`opencode-carto` combines a **thin TypeScript/ESM OpenCode host layer** with a **native Rust N-API core** (`crates/carto-core` + `crates/carto-napi`). This document explains why the split exists, what each crate and module owns, and how a query executes end-to-end.

---

## High-Level Topology

```text
OpenCode V2 Host (Node / Bun)
  └─ src/index.ts               Plugin.define, tool/agent transforms, context hook, permission closure
       ├─ src/lsp.ts            Fail-open host LSP H -> R verification bridge
       └─ src/map.ts            Async permission-checked FS walker, cursor & stamp stores, response renderer
            └─ src/native.ts    Loads native/carto.<platform>.node via createRequire (Bun & Node compatible)
                 └─ crates/carto-napi    Thin N-API v3 (napi8) FFI bindings + memoized matcher bridge
                      └─ crates/carto-core   Pure Rust analysis engine (zero N-API dependency)
```

### Why Keep a Thin JS/TS Host Layer?

OpenCode V2 loads plugins as in-process ESM modules (`@opencode/plugin`) and injects live async JavaScript host hooks that must execute inside every traversal:
- `ctx.permission.assert({ action: "glob" | "read", resources: [path], ... })` — awaited before touching any directory or file.
- `call.signal` (`AbortSignal`) — cooperative cancellation across async boundaries.
- `ctx.storage` — async host-owned persistent key-value store (`CARTO_PERSIST_INDEX=1`).
- `ctx.lsp` / `ctx.experimental.lsp` — dynamic host LSP verification methods.
- `ctx.tool.transform`, `ctx.agent.transform`, `ctx.session.hook("context", ...)` — mutating OpenCode's live registry.

Keeping async I/O and host-permission orchestration in JS while running **all parsing, semantic analysis, graph algorithms, scanning, hashing, config parsing, and formatting in Rust** avoids 10,000+ cross-thread callback round-trips on large permission-checked walks while delivering native Rust CPU and memory performance.

---

## Rust Workspace (`crates/`)

### `crates/carto-core` (Pure Rust Library)

All core logic lives in `crates/carto-core` with **no N-API dependency**, allowing fast standalone testing via `cargo test --workspace`.

| Module | Responsibility |
| --- | --- |
| `syntax.rs` | Single-file JS/TS/JSX/TSX AST & lexical binding extractor built on **`oxc_parser` + `oxc_semantic`**. Extracts declarations, imports/re-exports (including dynamic `import()` and `require()`), calls, `new` constructions, callback/value references, lexical shadowing, class inheritance metadata, `this`/`super` and same-file class method dispatch, object method ownership, and falls back to `scan::parse_non_ts_file` on truncated head/tail windows (`incomplete: true`). |
| `semantic.rs` | Multi-file JS/TS semantic engine built on **`oxc_parser` + `oxc_semantic`** (replaces `ts.createProgram` + `ts.TypeChecker`, removing `typescript` from runtime dependencies). Resolves cross-file import/export aliases, barrel re-exports, star re-exports, namespace imports, classified usages (`imports`, `exports`, `calls`, `constructs`, `reads`, `writes`, `type`), class/interface `hierarchy` & `implementations`, and cross-file parameter/assignment/return heuristic `flow`. |
| `frameworks.rs` | AST-backed route, React hook, OpenCode hook, NestJS decorator, and error-origin detector on `oxc_parser` for JS/TS, plus comment-masked Python/multi-language route & error scanners. |
| `scan.rs` | Multi-language tokenizer, camelCase/Unicode term & concept scorer, comment/string masker preserving UTF-16 column alignment, compact signature formatter, declaration & import extractors (Python, Go, Rust, Luau, GDScript, Java, Kotlin, C/C++, C#, PHP, Ruby, Swift, Dart, Scala, Elixir, Lua, JS/TS), and single-call `parse_non_ts_file`. |
| `graph.rs` | Graph analyzer powering `callers`, `callees`, `references`, `trace`, `tests`, `changed-impact`, `cycles`, `unused`, `path`, `call-tree`, `dependents`, and `impact`. Includes cycle-safe barrel re-export resolution, ambiguity preservation on conflicting `export *`, and class inheritance method dispatch. |
| `modules.rs` | Generic BFS `shortest()` path finder and `module_report()` (`module-path`, `modules`, `diagram`, `boundaries`, `health`, `unused-exports`). |
| `store.rs` | Thread-safe Rust-resident LRU `GraphStore` caching `Arc<ParseResult>` keyed by session/root/path/content-hash. Powers `analyze_cached` and `ambiguity_cached` by applying per-request authorized import target overlays without re-serializing `GraphFile[]` across N-API. |
| `questions.rs` | Natural-language question interpreter for the supported intents (`interpret`, `prepare_query`, `needs_symbol`, `guidance`, `ambiguity`, `next_step`). Returns `None` when unchanged so JS callers preserve object reference identity. |
| `budget.rs` | Budget preset resolver (`resolve_preset`), UTF-8 boundary-safe truncation (`slice_utf8`), and shared-directory row compaction (`compact_rows`). |
| `glob.rs` | `.gitignore`/`.cartoignore` line parser, glob-to-regex compiler, and cached regex matcher (`OnceLock<Mutex<HashMap<String, Regex>>>`). |
| `cache.rs` | Native SHA-256 (`sha2`) `hash_content`, deterministic `compute_stamp_id`, and persistent cache JSON schema validation & pruning. |
| `config.rs` | `.carto.json` JSON parser, sanitizer, and numeric bound clamping. |
| `facts.rs` | Host fact-store SHA-256 identity (`syntax-v5`), direct-mapped slot computation, checksum validation, and payload encoding. |
| `git.rs` | Stack trace extractor and parsers for `git log -S`, `git diff --unified=0`, `git status -z`, and `git log --name-only` co-change logs. |
| `resolve.rs` | JSONC `tsconfig.json`, `.luaurc`, and Rojo `default.project.json` parsers, companion file stem matcher, `pnpm-workspace.yaml` parser, and `package.json` `exports` resolver. |
| `map_helpers.rs` | Unicode-safe path segment & scope validation, pointer hit formatter, control-character-safe peek snippet builder, and file/directory hit diversification. |
| `utf16.rs` | Fast byte-offset to `(line, utf16_col)` index matching TypeScript and LSP UTF-16 coordinates (with an ASCII fast path). |

### `crates/carto-napi` (Node-API Bridge)

Exposes `carto-core` functions to Bun and Node.js (`napi = "3.18"`, `napi8` ABI):
- Uses a memoized matcher wrapper (`HashMap<String, bool>`) around JS `matches(s: string) => boolean` callbacks so each unique symbol or file name crosses N-API at most once per query.
- Compiled to `native/carto.<platform>.node` by `scripts/build-native.mjs`.

---

## Query Execution Lifecycle

1. **Question Preparation:** `src/map.ts` calls `prepareQuery` (Rust `questions.rs`) to normalize paths, interpret plain-English questions, or restore cursor metadata.
2. **Scope & Config:** `validateScope` (Rust `map_helpers.rs`) rejects absolute paths, `..` traversal, and unsafe names. `loadCartoConfig` authorizes and parses `.carto.json` via Rust `config.rs`.
3. **Authorized Discovery:** `map.ts` walks directories in 2,048-entry batches, calling `check("glob", absPath)` before every `lstat`/`opendir` and filtering entries through Rust `glob.rs` ignore rules.
4. **Authorized Read & Rust Parsing:** For each selected file, `map.ts` calls `check("read", absPath)`, checks the session `LruFileCache`, hashes content with Rust `sha2`, and calls `parseFile` -> Rust `store::parse_file_cached`. The parsed `Arc<ParseResult>` stays resident in Rust memory, linked to JS via a `WeakMap<GraphFile, string>`.
5. **Module Resolution:** `workspaceResolver` resolves import specifiers on demand using Rust `resolve.rs` parsers (`tsconfig.json`, `pnpm-workspace.yaml`, `package.json` `exports`) with per-path `glob` authorization and `realpath` symlink checks.
6. **Graph / Semantic Analysis:**
   - Graph intents pass lightweight `{ key, file, targets }` handles to Rust `store::analyze_cached` — avoiding full `GraphFile[]` serialization on warm queries.
   - Semantic intents pass `(file, text)` windows and resolved `(from, specifier, target)` triples to Rust `semantic::semantic_report_edges`.
   - Optional LSP promotion (`src/lsp.ts`) upgrades top `H` candidates to `R` within a 400 ms budget.
7. **Budgeted Rendering & Continuation:** Hits are ranked, diversified (`diversify_indices`), optionally enriched with `build_peek_lines`, compacted (`compact_rows`), and sliced to fit strictly within `bytes` (UTF-8) including `STOP`, `NEXT`, `STAMP`, `STALE`, `STATS`, and `HINT` footers. Any unfinished state is saved as a single-use cursor in `src/budget.ts`.

---

## Native Packaging Strategy

- **Local development:** `bun run build:native` compiles `crates/carto-napi` in release mode and writes `native/carto.<platform>.node`.
- **CI & npm publishing:** `.github/workflows/publish.yml` cross-compiles all 6 Linux (`x64`/`arm64`, `gnu` & `musl`) and macOS (`arm64`/`x64`) `.node` binaries on `ubuntu-latest` with Zig + `cargo-zigbuild`, compiles Windows `x64` and `arm64` on `windows-latest`, verifies every artifact's format and architecture (`scripts/verify-native.mjs`), runs Alpine Docker smoke tests (`node:22-alpine` & `oven/bun:alpine`), verifies the package with `CARTO_SKIP_NATIVE_BUILD=1 bun run release:verify`, and publishes the unified `opencode-carto` tarball with npm Sigstore provenance.
- **Runtime resolution (`src/native.ts`):** Detects Linux `glibc` vs `musl` and resolves the matching `native/carto.<platform>.node` target first, falling back to `native/carto.node` for custom local builds.
