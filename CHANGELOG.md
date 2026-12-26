# Changelog

All notable changes to `opencode-carto` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [5.7.1] - 2026-12-26

### Changed

- **Modular fast-path graph execution (`fastGraphMap`):** Split the monolithic `map()` entrypoint into a lean ~60-line dispatcher plus a dedicated `fastGraphMap()` path for standard graph queries (`callers`, `trace`, `dependents`, `references`, `callees`, `call-tree`, `tests`), cutting cold-start JIT/bytecode compilation latency by >30 ms and reducing Peak RSS below every prior release.
- **Rust compiled graph snapshots, snapshot-ID handles & zero-callback native matching:** Added `CompiledGraph` caching per `(snapshotId, EdgeProfile)` (including `dependents` and `impact`), integer `snapshotId` handles (`analyze_cached_by_id` / `ambiguity_cached_by_id`), direct N-API object hit marshaling, and native Rust `TermMatcher` + fast-reject `score_term` so both exact and smart graph queries execute with 0 N-API JS callbacks and 0 graph rebuilds.
- **Parallel Rust disk read + slim batch parsing & per-session stat warm cache:** Added 4-thread `read_and_parse_slim_batch` (eliminating JS `Buffer`/UTF-8 allocations and N-API content copies on cold graph scans), batched `touch_cached_batch` + per-session `statWarm` reuse on warm queries, lazy on-demand `GraphFile` hydration (`get_cached_graph`), verified-directory import probing (`verifiedDirs`), stat-keyed `tsconfig.json`/`package.json`/`.gitignore` caches, and `lstatSync({ throwIfNoEntry: false })` metadata checks.

## [5.7.0] - 2026-12-26

### Added

- **Typed injected-receiver & dynamic `path` resolution:** Resolves multi-hop property chains (including optional chaining like `client.wordForge?.handle(...)`), class/interface field types, and ambient `declare module "..."` augmentations in Rust (`carto-core`), plus emits heuristic dynamic-receiver candidates with exact `file:line` coordinates when a handler calls an untyped injected manager instead of returning a flat `no_matches`.
- **Exported singletons, static factories & callable object properties:** Tracks `export const mgr = new Manager()`, `export default new Manager()`, `Manager.getInstance().method()`, and arrow/function object properties (`execute: async (msg) => ...`) in `oxc` syntax & receiver analysis.
- **Explicit `from` & `includeTests` tool parameters:** Added validated `from` endpoint support alongside `to` / `toFile` for `module-path` and `path`, and `includeTests` opt-in filtering (the OpenCode plugin now excludes test/spec files by default from `callers`, `usages`, `references`, `trace`, `callees`, `call-tree`, `dependents`, `path`, `module-path`, `unused`, and `unused-exports`, reporting `excludedTests` counts and falling back to test hits when only tests match).
- **Subsystem `architecture` summary & routed-intent reporting:** `architecture` scans now report top-level source subsystems with file counts (`src/commands/ subsystem (N files)`), and auto-routed / re-routed queries surface `routed` in JSON output and `no_matches` hints.

### Changed

- **Generous default plugin budgets & clipped-count reporting:** Raised OpenCode plugin default response ceilings to `2048` UTF-8 bytes for text and `4096` bytes for JSON (up to `8192` bytes and `128` rows max), with `shown`/`total` fields in clipped JSON and `results=N/M` in clipped text footers.
- **Automatic graph coverage & faster TS ESM import resolution:** Unconfigured graph queries (`path`, `module-path`, `cycles`, `dependents`, etc.) now continue up to `16,384` candidates (16s traversal budget) with 8-hop path defaults; `resolveModule` remaps TS ESM `.js` → `.ts`/`.tsx`/`.mts`/`.cts` for both relative and `tsconfig.json` `paths` aliases and probes exact/remapped targets before extension/index sweeps (cutting `.js` import probes from 18 to 2).
- **Warm graph merging, batched cursor reauthorization & transparent stale recovery:** Multi-page traversals now merge parsed graph records into the session cache instead of overwriting earlier pages, cursor resume batches `glob` and `read` permission checks in groups of 16, non-eligible directory churn (logs, lockfiles, `.sqlite-wal`, gitignored files) no longer triggers false `stale_cursor` failures, and the OpenCode plugin retries a stale cursor once transparently.
- **Grouped `dependents` & richer disambiguation:** Duplicate imports of the same target from one file are grouped with line numbers (`lines 1, 2`), `Multiple definitions` hints list up to 3 candidate `file:line` locations, `module-path` accepts unique path suffixes and reports which endpoint was missing, and `cycles` reports local value-edge and unresolved-import counts.

### Fixed

- **Explicit-intent natural-language normalization (`usages`, `trace`, `path`, `module-path`, `cycles`):** `prepareQuery` now normalizes plain-English questions even when an explicit `intent` is supplied — fixing `intent: "usages"` with `"Where is X used?"` (which previously matched unrelated words like `used`/`focused`), routing `"How does A reach B?"` with `intent: "trace"` to `path`, routing caller/trace questions under `intent: "path"`, supporting `A → B` / `A -> B` arrow pairs (with or without explicit `intent` / `toFile`), and expanding `cycles` phrasing.
- **`"Who imports <file>?"` first-pass coverage:** Included `dependents` in the automatic graph budget, batched read prefetching, and warm graph cache so importer lookups complete on the first pass instead of stopping at 24 steps.

## [5.6.2] - 2026-12-26

### Changed

- Batch OpenCode permission checks and reuse unchanged graph records across compatible queries within a session. Automatic graph traversal can visit up to 8,192 candidates with an eight-second traversal budget.
- When an exact path is missing, suggest paths through a unique event module's `execute` handler or a class method. Inferred endpoints carry heuristic confidence.

## [5.6.1] - 2026-12-26

### Fixed

- Continue large default graph scans within a bounded request and reuse small syntax parses across intents. Separate hydrated graph facts from declaration caches.
- Prune unrelated subtrees before ranking and continue sparse filtered searches. Quick wildcard discovery defaults to layout.
- Accept the `exact` intent shorthand and `minBytes` response budget floor.

## [5.6.0] - 2026-12-26

### Added

- Bounded context queries with call paths, framework and storage evidence, test links and explicit uncertainty.
- Typed receiver, interface, provider, callback and event analysis; Vue, Svelte and JSX references; HTTP and Prisma relationships.
- Optional LSP reference and incoming-call discovery, Git base comparisons, signature and hunk review, and scripted accuracy, latency and cache checks.

### Changed

- Rank concepts using normalized identifiers, local call and dependency evidence, term rarity and length. Refresh persisted syntax facts for the expanded graph schema.

## [5.5.0] - 2026-12-26

### Changed

- Targeted discovery reads up to 128 KiB per file and prioritizes likely modules on large searches. Explicit samples and offsets keep their 32 KiB windows.
- Bare identifier misses can suggest a nearby declaration without reporting it as a hit. Inline context favors signatures and enclosing code.

### Fixed

- Clipped-file diagnostics no longer trigger a multiple-definition hint when fewer than two files contain matching definitions.

## [5.4.0] - 2026-12-26

### Changed

- Natural-language definition misses suggest up to three nearby names and locations separately from hits. Equally ranked definitions prefer implementation files over benchmarks and tests.
- Pages distinguish traversal steps from returned results and report known remaining matches. Text responses favor context for a single definition and compact locations for broad searches.

## [5.3.0] - 2026-12-26

### Added

- **Built-in search tool cross-references (`annotateSearchTools`):** In `balanced` and `preferred` modes, Carto now appends a concise 1-line cross-reference to OpenCode's `grep` and `glob` tool descriptions via `ctx.tool.transform`, redirecting symbol lookups, callers, imports, and layout questions to `carto` while keeping `grep`/`glob` intact. Disabled in `passive` mode or via `options.annotateSearchTools: false`.
- **Reactive `execute.after` nudge hook (`nudge`):** Tracks per-session consecutive `grep`/`glob` streaks (excluding the `carto` subagent, resetting whenever `carto` runs) and appends a rate-limited `[carto tip]` with an extracted symbol query after repeated search loops (or immediately on symbol-shaped `grep` calls in `preferred` mode). Capped at 2 nudges per session with a 6-call cooldown; disabled in `passive` mode or via `options.nudge: false`.
- **Bundled OpenCode navigation skill (`registerSkill`):** Registers an embedded `carto-navigation` skill via `ctx.skill.transform` (`autoinvoke: true` in `preferred` mode, preserving any existing project skill of the same name). Disabled in `passive` mode or via `options.registerSkill: false`.
- **Expanded natural-language question parsing:** Added support for common agent phrasings including `find callers of X`, `callers of X`, `where is X called`, `definition of X`, `find symbol X`, `locate X`, `usages of X`, `uses of X`, `refs to X`, `trace X`, `upstream callers of X`, `call tree of X`, `downstream calls from X`, `subclasses of X`, `inheritance of X`, `impact of renaming X`, `blast radius of X`, `imports of <file>`, `importers/dependents of <file>`, `exports of <file>`, `related files for <file>`, `repo layout`, `project structure`, `api routes`, `circular dependencies`, `dead code`, `git changes`, `changed impact`, and `who throws X` — while keeping single-word identifiers strictly literal.

### Changed

- **First-call effectiveness defaults:** Bare text `carto` tool calls (no explicit `preset`, `bytes`, `peek`, or `format: "pointer" | "json"`, and no `.carto.json` preset) now default to `bytes: 1024` and `peek: 1`, returning resolved coordinates plus an inline context line on the first call without displacing coordinate hits or requiring a follow-up `read`. Direct `map()` calls and explicit `bytes`/`peek`/`preset` arguments remain unchanged.
- **Lower-friction tool schema & Code Mode pinning:** Reordered `carto` input parameters so `query`, `scope`, `intent`, `targetFile`, `to`, `toFile`, `peek`, and `bytes` appear first, marked `carto` as idempotent (and `pinned` when `mode !== "passive"`) for OpenCode Code Mode, sharpened `guidance()`, subagent description, and `context` hook system routing, and improved `no_matches` hints to keep agents inside Carto.

## [5.2.0] - 2026-12-25

### Security

- **Git invocation hardening:** Prepended `--no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false -c diff.external= -c core.pager=cat -c protocol.file.allow=never` to all `git` subprocess calls so malicious repository `.git/config` hooks cannot execute arbitrary commands; switched `git log -S` to `-S<symbol>` to block flag injection on leading-hyphen symbols.
- **Permission & path enforcement:** Added `.git` authorization checks before Git subprocesses, symlink/realpath verification on `changes` hits, and ancestor `.gitignore`/`.cartoignore` enforcement on `coChanged` and `stackFrames` paths.
- **Least-privilege subagent:** Removed hardcoded third-party `aft_*` tool names from the `carto` subagent's default allowlist and prompt; added an explicit `extraAllowedTools` plugin option for opting in custom read-only tools.

### Added

- **Expanded prebuilt native platform matrix:** Publish workflow now builds prebuilt `.node` binaries for `darwin-arm64`, `darwin-x64`, and `linux-arm64` in addition to `linux-x64` and `win32-x64`, with Linux musl detection and clearer missing-binary guidance.
- **Modern repo layout support:** Allowed `$`-prefixed route/directory names (`$postId.tsx`, `users.$id.tsx`, `$lib`), scoped default ignores for `build`/`out`/`target`/`vendor`/`generated` to repository root (allowing `src/build/`, `src/target/`, and explicit scopes), and expanded `intent: "config"` to discover `.eslintrc*`, `.prettierrc*`, `.babelrc*`, `.editorconfig`, `.npmrc`, `.nvmrc`, `.carto.json`, and `.github/workflows/*.ya?ml`.

### Changed

- **Decoupled graph traversal budget:** Unconfigured graph queries can now traverse up to `512` steps per page (with a 2.5s wall-clock safety bound) while keeping the `768`-byte response cap, avoiding multi-page empty waits on medium repositories; explicit `preset` or `steps` values remain respected, and discovery queries remain capped at `64` steps.
- **Fair-share multi-session cursor eviction:** Replaced global FIFO cursor eviction with fair-share eviction targeting the session holding the most cursors when global limits are reached.
- **Native path filtering & cache sync:** Added Rust-side `NativePathFilter` (eliminating per-file ignore/glob array marshaling across N-API), unlocked global regex matching outside mutexes, protected the global Rust `LruGraphStore` floor (`256..1024`), synced JS/factStore cache hits into Rust, and included `strict` in corridor cache keys.
- **Reasoning-model compatibility & coverage clarity:** Preserved `maxTokens` when `thinking`/`thinkingBudget`/`reasoning` options are present on the `carto` subagent, reconciled `guidance` navigation hints with `concept` auto-routing, and reported `"oxc"` for semantic `coverage.resolution`.

### Fixed

- **Strict byte budgets & pagination:** Enforced the requested `bytes` ceiling on `stopEarly` responses, reserved `NEXT cursor=...` bytes before row selection, and prevented overflow trimming from dropping `NEXT` or desynchronizing `emitted`/`deferred` cursor sets.
- **Cached ambiguity fallback:** Fixed `ambiguityCached` N-API return shape (`{ hit, message }`) so cache misses properly fall back to full ambiguity detection instead of silently returning `undefined`.
- **Rust & multi-language scanning:** Fixed Rust lifetime syntax (`'a`, `'static`, `'_`) being corrupted as single-quoted string literals, and stripped comments/docstrings before non-TS import extraction so commented imports in Python, Luau, GDScript, and Rust no longer create phantom dependencies.
- **JS/TS AST, semantic & Vue/Svelte accuracy:** Added JSX element calls, JSX spread/handler references, object/array/ternary/assignment/constructor-argument value references, arrow class fields, multiline destructured `require(...)` bindings, barrel-re-exported class inheritance, quote-aware Vue/Svelte `<script generic="...">` parsing (including semantic mode), `export *` ambiguity handling in `semantic.rs`, `export * as ns` / destructured / namespace exports, `exported`/`kind` filtering and parameter exclusion in `definitions`, and skipped class members in `unused-exports`.

## [5.1.0] - 2026-12-25

### Added

- **Roblox Luau (`.luau` / `.lua`) support:**
  - Comment & string masking for `--` line comments, `--[[ ... ]]` / `--[=[ ... ]=]` block comments, long strings, and floor division (`//`) without false comment stripping.
  - Declarations for Luau `export type` / `type` / `type function`, `function` / `local function`, table & method definitions (`Module.fn`, `Player:Method`, `Module.fn = function`), and top-level constants/variables.
  - Require resolution for Luau require-by-string (`./`, `../`, `@self/`, `.luaurc` `@alias/`), Roblox instance paths (`script.Parent`, `game:GetService(...)`, `:WaitForChild(...)`, `:FindFirstChild(...)`, local service/folder alias chains), and Rojo `default.project.json` mounts (`$path` trees), plus `init.luau` / `*.server.luau` / `*.client.luau` entry points, `*.spec.luau` / `*_test.luau` test detection, `error(...)` origins, `.luau` stack trace frames, and Roblox project/config discovery (`default.project.json`, `wally.toml`, `pesde.toml`, `.luaurc`, `selene.toml`, `stylua.toml`, `aftman.toml`, `rokit.toml`).
- **Godot GDScript (`.gd`) support:**
  - Comment & multiline string masking (`#`, `##` doc comments, `"""..."""`, `'''...'''`) with `##` doc-comment concept scoring.
  - Declarations for `class_name`, inner `class`, `func` / `static func`, `signal`, `enum`, `const`, `var`, and Godot 3/4 annotations (`@export`, `@export_range`, `@onready`, `@rpc`, etc.).
  - Dependency & call-graph resolution for `res://` paths (auto-locating nearest `project.godot` root), relative `preload(...)` / `load(...)` / `ResourceLoader.load(...)`, `extends "..."` script inheritance with `super.*` resolution, same-file `self.*` resolution, GUT / gdUnit4 test file detection (`test_*.gd`, `*_test.gd`), `push_error(...)` / `printerr(...)` origins, `res://...gd:line` stack trace parsing, and Godot manifest/config discovery (`project.godot`, `export_presets.cfg`, `plugin.cfg`).

## [5.0.0] - 2026-12-23

### Changed

- **Native Rust Core (`crates/carto-core` + `crates/carto-napi`):** Replaced the TypeScript compiler and JS analysis hot paths with a native Rust N-API addon powered by `oxc_parser` + `oxc_semantic`, with a Rust-resident LRU `GraphStore` for warm queries.
- **Breaking / Packaging:** Removed `typescript` from runtime `dependencies` (reducing cold-start latency by >8× and peak RSS by ~90 MiB). Shipped prebuilt native `.node` binaries for Windows x64 and Linux x64.
- Ported JS/TS syntax & multi-file semantic analysis (`definitions`, `usages`, `hierarchy`, `implementations`, `flow`), graph analysis, module reports, question interpretation, UTF-8 budgeting & compaction, multi-language scanning, glob/ignore matching, SHA-256 content/stamp hashing, persistent cache & host fact validation, `.carto.json` / `tsconfig.json` / `pnpm-workspace.yaml` / `package.json` export parsing, Git output & stack-trace parsing, and `map.ts` scope/peek/pointer/diversification helpers to Rust.

## [4.0.0] - 2026-12-23

### Added

- The question guide now covers all 37 intents, including module reports, imports, exports, routes, config, entry points, Git history and test discovery. Contextual hints help select an endpoint or retry incomplete searches.
- Added paired caller benchmarks, a held-out JS/TS scorer, seeded reliability checks and a standalone OpenCode registration check for the packed plugin.
- Ask about references, inheritance, Git change impact, local value flow and import paths without choosing an intent. Explicit search settings remain available.
- Ask for shortest call paths, upstream traces, downstream trees, test callers and JS/TS implementations in plain English. Path questions support `targetFile` and `toFile` for selecting specific definitions.

### Fixed

- Query-only continuations retain prefix, fuzzy and automatic matching. Stale and invalid cursors explain how to restart.
- With `checkStale`, directory membership changes invalidate pending pages even when directory timestamps coincide.
- The upgrade example now loads the built package directory. Plugin transforms respect pre-existing Carto agents across registry rebuilds.
- Inferred symbol questions default to exact matching. Literal searches retain their interpretation across pages.

### Changed

- `balanced` and `preferred` add a short navigation recommendation to outgoing model requests when the Carto tool is available. Use `passive` to disable the recommendation.
- Graph searches without an explicit preset or step limit can visit 64 candidates per page instead of 24. This lets more searches return relationships on the first page. The default response budget remains 768 bytes. Set `preset: "normal"` in the query or `.carto.json` to keep the earlier traversal limit.
- **Breaking:** With no intent, Carto interprets common navigation questions as structured searches. Set `intent: "understand"` to preserve literal keyword searches. Explicit intents, strict and exact queries retain their meaning.
- Tool descriptions now explain when to use Carto and when to delegate multi-file navigation. Set the plugin's `guidance` option to `passive`, `balanced` (default) or `preferred`.

## [3.2.7] - 2026-12-21

### Changed

- Added a repeatable caller benchmark for real checkouts, including cold and warm runs, peak memory and response size across pages.
- Added an installed-package check for the OpenCode V2 plugin and troubleshooting guidance for registration errors.
- Release tests now check the documented intent list, preset limits and changelog version.

## [3.2.6] - 2026-12-21

### Fixed

- Python searches recognize multiple module aliases and grouped imports on one line and ignore aliases in trailing comments.
- Go receiver methods are recognized with compact spacing. Rust functions with `const`, `unsafe` or `extern` qualifiers are indexed under their actual names.

## [3.2.5] - 2026-12-21

### Fixed

- JS/TS call graphs now follow simple inherited methods across direct class imports, distinguish static calls from instance calls and handle `this` and `super` in class methods.

## [3.2.4] - 2026-12-21

### Fixed

- Caller searches follow long and cyclic JavaScript and TypeScript re-export chains without the previous 24-module cutoff. Distinct definitions behind nested wildcard exports stay ambiguous, and explicit re-exports take precedence.
- Namespace re-exports no longer resolve as direct calls to same-named functions.

## [3.2.3] - 2026-12-21

### Fixed

- Concurrent requests for the same page keep the original response format when one request consumes the cursor during setup.
- Carto checks for cancellation after permission checks and immediately before consuming a continuation.

## [3.2.2] - 2026-12-21

### Fixed

- Carto now discovers files and folders with Unicode symbols such as `🌱` and combining marks after the first character. The same rules apply to `scope`, `targetFile` and `toFile`.

## [3.2.1] - 2026-12-21

### Fixed

- Caller searches now recognize direct JS/TS calls inside parentheses and TypeScript assertions, including wrapped namespace receivers.
- Compact text keeps the original paths when a shared header would take as many bytes or more.

### Changed

- Saving a cursor reuses the recorded sizes of retained pages.
- Release checks now include 210 labeled caller examples. The local benchmark reports warm p99 latency and process peak RSS.
- Added a quick start and regression checks for pagination, Unicode output sizes and file renames.

## [3.2.0] - 2026-12-20

### Added

- JS/TS definitions, classified usages, hierarchy, implementations and heuristic value flow over authorized source windows.
- Shortest call and module paths, downstream call trees, module diagrams, boundary and health reports, unused-export candidates, concept search and file history.
- Git hunk filtering, strict term matching, ranking scores, coverage diagnostics and opt-in incremental graph facts in OpenCode plugin storage.
- Labeled accuracy checks, filesystem and synthetic graph scale checks, isolated host validation and installed-package query tests.

### Fixed

- Removed unrelated declarations from specialized results. Added syntax-aware route and error detection, metadata-only configuration discovery and same-line exports.
- Fixed Windows directory imports, ambiguous star exports, target filtering, LSP destination checks, cursor invalidation and wide-directory pagination. Oversized responses signal partial coverage.

## [3.1.0] - 2026-12-20

### Fixed

- Added compiler-backed TypeScript and JavaScript analysis for symbols, calls, callback references, shadowing, destructuring, typed arrows, generics, and class methods.
- Added `targetFile` graph disambiguation and the `references` intent for callback and value references.
- Preserved cursor state after invalid resumes, isolated session caches and cursors, detected stale pages, retained large-directory candidates, and made shard pagination resumable.
- Fixed explicit-file filters, wildcard exports, clean-tree `changes`, route fixture false positives, same-line deduplication, and type-only cycle handling.
- Hardened permission checks around metadata, resolution, stale checks, negative caches, and workspace discovery. Persistent repository caches remain disabled for plugin-host requests and read-only calls.
- Improved TypeScript path inheritance and baseUrl resolution, pnpm workspace discovery, CommonJS probes, Python docstring masking, and declarations for Kotlin, Java, C and C++ fixtures.
- Added audit regression tests, package smoke testing, lint and formatting checks, and Node 20/22/24 CI coverage.

### Compatibility

- `typescript@6.0.3` is now a runtime dependency used as a syntax analysis engine. It is externalized from the bundled entry point and receives no compiler host capable of reading outside the authorized source window.

## [3.0.0] - 2026-12-20

### Added

- `callers`, `callees`, `trace`, `tests`, `changed-impact`, `cycles`, and `unused` queries with bounded graph traversal and structured JSON results.
- Content-keyed session index, confidence ranking, named and namespace bindings, alias and barrel resolution, Python local imports, nested TypeScript paths and package workspaces.
- Larger automatic read windows, continuation for clipped files, and `bun run bench` for accuracy, latency and response-size checks.

### Fixed

- Retain pending results and persistent declarations beyond the first 64 entries. Preserve absolute line numbers in tail/offset reads and snippets.
- Detect named imports and aliased callers in reverse lookups; avoid treating unrelated object methods as direct callers.

### Upgrade notes

- Rebuilds the optional version-1 metadata cache on demand. Invalid, expired or mismatched cursors return `invalid_cursor`. Use the original query when resuming.
- Explicit samples with omitted content report `partial`. Graph and deep/full scans read up to 1 MiB per file. Static graph and unused-code findings need verification for dynamic dispatch.

## [2.0.1] - 2026-12-20

### Fixed

- Zoom 2 and impact searches now find calls in variable initializers, arrow functions, and inline function and method bodies, including nested and recursive calls.
- Inline method names and named function expressions are excluded from call hints. Pointer output and LSP verification now preserve the original column of indented calls.

## [2.0.0] - 2026-12-20

### Added

- **Parallel Shard Briefs (`shards`)**: Added optional `shards` parameter (`1..8`, default `1`) to deterministically partition candidate scopes into non-overlapping `NEXT cursor=... shard=i/n` briefs under a `SHARDS` header, preserving `scope`, `intent`, filters, `.gitignore`/`.cartoignore` rules, and safety checks across concurrent subagents.
- **Pointer-Only Handoff Mode (`format`)**: Added optional `format: "default" | "pointer"` (default `"default"`). `"pointer"` strips prose, signatures, and peeks to emit compact `<D|R|H> <path>:<line>[:<col>] <symbol?>` coordinates (and `<D> <path>/`) while keeping `compact`, `STOP`, `STATS`, `NEXT`, and `STAMP`.
- **Tiny Snippet Peeks (`peek`)**: Added optional `peek` parameter (`0..5`, default `0`) to attach 1–5 line source windows around top-ranked hits, skipping blank/comment-only neighbors, clipping cleanly on UTF-8 codepoint boundaries within `bytes` without dropping coordinates or footers, and automatically ignored in `"pointer"` mode.
- **Negative-Space Ledger**: Added a bounded in-memory, session-scoped ledger (opt-out via `.carto.json` `cache.enabled: false`) caching normalized `no_matches` queries and empty traversal corridors with `lstat` snapshots of visited directories, files, `.gitignore`, `.cartoignore`, and `.carto.json`. Repeat unchanged queries return `STOP no_matches 0/<steps> cached` without rescanning and automatically invalidate when files change.
- **Hash-Stamped Stale Guards (`since`, `checkStale`)**: Tracked file stamps (`mtimeMs`, `size`, and SHA-256 content hash prefix) for mapped entries, emitted deterministic `STAMP s_<8hex>` footers, and added `since` and `checkStale` parameters to emit `STALE <path>` markers and invalidate cached symbols/stamps/negative entries (including same-size content edits when `checkStale: true`).
- **Adaptive Budget Sizing (`adaptive`, `preset: "auto"`)**: Added conservative starting budgets for narrow/exact lookups that expand smoothly within explicit user `steps`/`bytes` hard ceilings on high fan-out or ambiguous queries (`dependents`, `impact`, `architecture`, etc.), reporting effective budgets in `STOP <status> <used>/<steps>`.
- **Opportunistic `H -> R` LSP Promotion**: Added runtime LSP capability probing (`src/lsp.ts`) over OpenCode's host context (`verify`, `documentSymbol`/`symbols`, `definition`/`goToDefinition`, `references`/`findReferences`) with permission checks, `150ms` per-call timeouts, `400ms` total budget, and silent fail-open to `H` when unavailable, denied, unsupported, or timed out.
- **Co-Change Ranking (`cochange`)**: Added bounded read-only `git log` analysis (`getCoChangedFiles`) surfacing files frequently modified alongside the target file or scope (`co-changed <n>x`), enabled on demand via `cochange: true` and automatically boosted inside `related` and `impact` intents (unless `cochange: false`), with graceful no-op fallback outside git repos or on abort.
- **Opt-In Persistent Map Cache**: Extended `.carto.json` `cache` with optional `persistent` (default `false`), `maxAgeMs`, and `maxEntries` bounds. Persists only invalidated index metadata (never file contents or secrets) via atomic temp-file writes to `.carto-cache.json` (gitignored) with symlink guards, schema version validation, and silent fallback on corrupt, unreadable, or stale cache files.
- **Tool Schema & Documentation**: Exposed all new parameters on the `carto` tool schema in `src/index.ts`, passed `{ hostContext: ctx }` into `map()`, ignored `.carto-cache.json` in `.gitignore`, and updated `README.md`.
- **Tests**: Added `test/features.test.ts` covering all nine features and expanded `test/index.test.ts` schema assertions (31 tests, 211 assertions).

### Changed

- Increased cursor ring buffer capacity (`MAX_CURSORS`) from `32` to `64` and extended `CursorState` with `ignoreRules` and `meta` so resumed shards inherit parent filters and ignore rules cleanly.
- Extracted `src/cache.ts` from `src/config.ts` (re-exporting `LruFileCache`, `sessionFileCache`, and `CachedFile` for full backward compatibility).
- Updated the `carto` publish workflow to add `concurrency` control, `workflow_dispatch`, `npm pack --dry-run` tarball verification, and idempotent GitHub Release creation from `CHANGELOG.md` while preserving OIDC Trusted Publishing (`id-token: write`).

### Security & Compatibility

- Strictly backward-compatible with `1.0.x` inputs and default outputs (`@opencode/plugin` `2.6.x`, Node 20+ / Bun 1.4+).
- Zero extra runtime dependencies (`@opencode/plugin` only), no network requests, no background services, and zero disk writes by default.
- Enforces `lstat` + `realpath` symlink/traversal guards and `glob`/`read` permission assertions across cached reads, co-changed files, LSP probes, and optional persistent cache directories/files.

## [1.0.0] - 2026-12-19

### Changed

- Stabilized public tool schema, output contract, and documentation.
- Added cross-platform CI matrix across Linux, Windows, and macOS.

## [0.9.0] - 2026-12-19

### Added

- Support for `.carto.json` repository configuration and `.cartoignore` ignore files.
- Bounded in-memory LRU file cache with `mtimeMs`/size invalidation.
- Added benchmark script (`bench/map.bench.ts`).

## [0.8.0] - 2026-12-19

### Added

- Added `architecture`, `routes`, and `config` intents.
- Added framework detectors (Express/Fastify/Hono, Next.js, FastAPI/Flask, Django, React hooks, OpenCode/NestJS hooks).
- Expanded import extraction for Java, Kotlin, C#, PHP, Ruby, C, C++, and Swift.

## [0.7.0] - 2026-12-19

### Added

- Added `impact`, `error`, and `changes` intents.
- Added stack trace frame parsing, error origin matching, and git-aware ranking of working-tree changes.

## [0.6.0] - 2026-12-19

### Added

- Added local module resolution for relative paths and `tsconfig.json` `paths` aliases.
- Added barrel re-export tracking and `R` confidence marker for resolved relationships.
- Added `dependencies`, `dependents`, `related`, and `exports` intents.

## [0.5.0] - 2026-12-19

### Added

- Added budget presets (`tiny`, `quick`, `normal`, `deep`, `full`), continuation cursors (`NEXT cursor=...`), `offset`, `sample` (`head`/`tail`), `compact` directory prefix factoring (`@ dir/`), and `stats` coverage footer.

## [0.4.0] - 2026-12-18

### Added

- Added `match` modes (`auto`, `exact`, `prefix`, `fuzzy`), `kind` and `exported` filters, `include`/`exclude` globs, and `signatures`.
- Added multiline declaration/import parsing and comment/string stripping.

## [0.3.0] - 2026-12-18

### Added

- Added token-based scoring, Go receiver methods and imports, class method parsing, multi-call line detection, `ext` filter, truncation hints, and README documentation.

## [0.2.0] - 2026-12-18

### Added

- Added per-file diversity capping, single-file scope support, `.gitignore` rules (including negation), import hints, and manifest discovery at zoom `0`.

## [0.1.0] - 2026-12-18

### Added

- Initial read-only `opencode-carto` OpenCode plugin under MIT license with bounded `carto` tool and read-only `carto` subagent.
