# opencode-carto

**Fast, read-only, budget-bounded repository navigation for OpenCode — powered by a native Rust (`oxc`) core.**

`opencode-carto` registers a `carto` tool and read-only `carto` subagent inside OpenCode V2. Instead of spending context on repeated `grep` + full-file `read` loops, Carto answers plain-English navigation questions in one shot with exact `file:line:col` coordinates, statically resolved import/call/type graphs, confidence markers (`D` / `R` / `H`), and strict UTF-8 byte budgets.

### Highlights in `5.7.1`

- **Breakthrough native Rust (`oxc`) speed & lowest memory ever:** Modular `fastGraphMap()` dispatch, pre-compiled Rust `CompiledGraph` snapshots (`EdgeProfile` including `dependents` and `impact`), integer `snapshotId` handles, 4-thread parallel Rust disk read + slim batch parsing, per-session stat warm caching, and zero-callback native term matching make `5.7.1` the fastest release across every metric — **2.3×–3.6× faster cold** (`30–39 ms`), **13×–26× faster warm** (`1.59–1.85 ms` p50, `2.43–3.17 ms` p95), and **11–17% lower peak RSS** (`84–87 MiB`) than `5.6.2`/`5.7.0` (and **23×–31× faster cold**, **94×–143× faster warm**, **~73% less memory** than `3.2.7`/`4.0.0`) with zero functionality loss.
- **One-shot natural-language & explicit routing:** Plain questions (`Who calls X?`, `Where is X used?`, `Who imports path/file.ts?`, `How does A reach B?`, `A → B`) normalize cleanly even when an explicit `intent` (`usages`, `trace`, `path`, `module-path`, `cycles`, `dependents`) is passed — eliminating keyword false positives and reporting `routed` when auto-routed.
- **Injected receivers, singletons & dynamic `path` candidates:** Follows typed property chains (`client.wordForge?.handle(...)`), ambient `declare module "..."` interface augmentations, exported singletons (`export const mgr = new Manager()`), static factories (`Manager.getInstance().method()`), and callable object properties (`execute: async (msg) => ...`), and surfaces `H` dynamic-receiver candidates with exact coordinates when static routes do not exist.
- **Clean signal by default:** Excludes test/spec files by default in OpenCode plugin graph queries (`callers`, `usages`, `references`, `trace`, `dependents`, etc.) with `includeTests: true` opt-in, groups duplicate `dependents` imports per file with line lists, includes candidate `file:line` locations on ambiguous definitions, and summarizes top-level source subsystems in `architecture`.
- **Generous defaults & resilient warm sessions:** Defaults OpenCode tool responses to `2048` bytes (text) / `4096` bytes (JSON, up to `8192` bytes) with `shown`/`total` reporting, merges warm session graph caches across multi-page scans, ignores non-eligible directory churn (logs, lockfiles, `.sqlite-wal`) on cursors, transparently retries a stale cursor once, and resolves TS ESM `.js` → `.ts` path aliases in 2 probes instead of 18.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Ask in Plain English](#ask-in-plain-english)
- [How Carto Works](#how-carto-works)
- [Reading Carto Output](#reading-carto-output)
- [Tool Reference: `carto`](#tool-reference-carto)
  - [Parameters](#parameters)
  - [Intents](#intents)
  - [Presets & Budgets](#presets--budgets)
- [Language Support & Limits](#language-support--limits)
- [Configuration & Caching](#configuration--caching)
- [Security & Safety Guarantees](#security--safety-guarantees)
- [Benchmarks](#benchmarks)
- [Upgrading & Rollback](#upgrading--rollback)
- [Compatibility](#compatibility)
- [Troubleshooting](#troubleshooting)
- [Development & Building from Source](#development--building-from-source)
- [License](#license)

---

## Quick Start

### 1. Install

```bash
bun add opencode-carto
# or
npm install opencode-carto
```

The release workflow stages version-matched `@ninelel/opencode-carto-*` optional dependencies. Keep optional dependencies enabled. Local source builds and older unified packages load bundled binaries. Prebuilt targets include **Windows x64/arm64**, **Linux x64/arm64 (glibc & musl)**, and **macOS arm64/x64** — no local Rust toolchain required.

### 2. Enable in `opencode.json`

Add `opencode-carto` to the `plugins` list in your project's `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-carto"]
}
```

### 3. Configure Model Guidance (Optional)

The `guidance` option controls Carto's tool description, system routing hint, `grep`/`glob` cross-references, reactive `execute.after` nudges, and the bundled `carto-navigation` skill:

- `balanced` *(default)* — recommends starting code navigation with Carto, annotates `grep`/`glob`, registers the `carto-navigation` skill, and adds a rate-limited tip after repeated `grep`/`glob` loops.
- `preferred` — strongly routes exploration to Carto first, sets `autoinvoke: true` on `carto-navigation`, and nudges on symbol-shaped `grep` calls.
- `passive` — registers only the `carto` tool and subagent with no prompt guidance, annotations, skill, or nudges.

Each adoption feature (`annotateSearchTools`, `nudge`, `registerSkill`) and read-only subagent allowlist (`extraAllowedTools`) can also be configured independently:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-carto",
      "options": {
        "guidance": "preferred",
        "annotateSearchTools": true,
        "nudge": true,
        "registerSkill": true
      }
    }
  ]
}
```

User and project instructions always take precedence. Guidance never modifies chat history, permissions, or repository files.

### 4. Try Your First Query

Ask OpenCode a plain question without choosing an intent:

```json
{
  "query": "Who calls loadCartoConfig?",
  "scope": "src"
}
```

Output in Carto's own repository:

```text
R src/map.ts:285 hop=1 map calls src/config.ts:loadCartoConfig
  285 |     const config = await loadCartoConfig(base, authorize, signal)
STOP complete 27/512
STAMP s_...
```

### Optional `AGENTS.md` Snippet

> ALWAYS call `carto` BEFORE `grep`, `glob`, or `read` when locating symbols, finding callers/usages, tracing imports/paths, checking change impact, or orienting in unfamiliar code. Ask plain questions (`Who calls X?`, `Where is X defined?`, `Where is X used?`, `Who imports path/file.ts?`, `How does A reach B?`, `What breaks if I rename X?`). Delegate multi-file investigations to the `carto` subagent. Follow `NEXT` with the original query and latest cursor. Verify `H` matches in source. Reserve `grep` for literal strings/regexes and `read` for targeted line ranges.

---

## Ask in Plain English

Carto interprets 38 structured question forms automatically when `intent` is omitted (and normalizes plain-English queries when a matching or compatible explicit `intent` is supplied):

| Question | Resolved Intent | Notes |
| --- | --- | --- |
| `Who calls save?` / `callers of save` | `callers` | Exact symbol match; excludes tests by default in plugin calls |
| `What does save call?` / `callees of save` | `callees` | Direct outgoing calls |
| `Trace callers of save` / `How does the request reach save?` | `trace` | Multi-hop upstream callers |
| `Show the call tree for run` | `call-tree` | Multi-hop downstream calls |
| `How does run reach save?` / `run → save` | `path` | Shortest call path (supports handler files, singletons, injected receivers) |
| `Which tests call save?` | `tests` | Direct & transitive callers in test files |
| `Show references to save` | `references` | Calls plus callback/value references |
| `Where is save defined?` / `locate save` | `definitions` | Native `oxc` JS/TS declarations |
| `Where is save used?` / `usages of save` | `usages` | Native `oxc` classified uses (`imports`, `exports`, `calls`, `constructs`, `reads`, `writes`, `type`) |
| `What implements Storage?` | `implementations` | JS/TS implementing classes & subclasses |
| `Show the hierarchy of Base` | `hierarchy` | JS/TS `extends` & `implements` graph |
| `How does value flow through run?` | `flow` | JS/TS heuristic value propagation |
| `Investigate submit` / `Show context for submit` | `context` | Entry declaration, downstream calls, HTTP/Prisma links, tests ([docs/context.md](docs/context.md)) |
| `What breaks if I rename save?` | `impact` | Consumers, callers, and test files |
| `What is affected by my changes?` | `changed-impact` | Git diff/status + importers + transitive callers (supports `baseRef` & `changedOnly`) |
| `Which files changed?` | `changes` | Working-tree or `baseRef` Git status |
| `Show history of save in src/api.ts` | `history` | Git pickaxe (`-S`) commit history for one file |
| `Import path from src/entry.ts to src/api.ts` / `src/entry.ts → api.ts` | `module-path` | Shortest resolved local import chain (also accepts explicit `from` + `toFile`) |
| `Show the module graph` | `modules` | Resolved local import edges |
| `Draw a dependency diagram` | `diagram` | Graphviz DOT edge statements |
| `Show module boundaries` | `boundaries` | Cross-directory / cross-package import edges |
| `Show module health` | `health` | Per-file imports, consumers, unresolved specifiers, functions, calls |
| `Find dependency cycles` / `circular dependencies` | `cycles` | Resolved local value-import cycles (excludes `import type`) |
| `Find unused functions` / `dead code` | `unused` | Unreferenced non-exported function candidates |
| `Show unused exports` | `unused-exports` | Exported functions with no observed importer in scope |
| `What does src/main.ts import?` | `dependencies` | Narrows `scope` safely to the named file |
| `Who imports src/api.ts?` | `dependents` | Full-repo graph budget, warm-cached, grouped by file with line numbers |
| `Show exports of src/api.ts` / `List public exports` | `exports` | Single-file or scope-wide public API |
| `Find files related to src/api.ts` | `related` | Companion tests/specs/types + direct imports + co-changed files |
| `Show the repository layout` | `understand` | Uses `zoom: 0` |
| `Show entry points` / `Show architecture` | `architecture` | Workspaces, manifests, entry points, framework hooks, and source subsystems |
| `Show routes` | `routes` | Express/Fastify/Hono, Next.js App Router, FastAPI/Flask, Django, React hooks |
| `List config files` | `config` | Metadata-only config, env, build, and workflow discovery |
| `Where is RangeError thrown?` | `error` | Throw/reject/raise/panic origins & stack trace frames |
| `Where can I extend register?` | `extend` | Plugin, factory, interface, and adapter registration points |
| `Where should I debug validate?` | `debug` | Guards, validation checks, and Git-modified files |
| `Find tests for save` | `test` | Keyword search prioritizing test suites & fixtures |
| `How does session caching work?` | `concept` | Identifier, call, dependency & doc ranking (no embeddings or network) |

### Question Rules & Escape Hatch

- **Literal keyword search:** Pass `intent: "understand"`, `strict: true`, or `match: "exact"` to disable question interpretation.
- **Exact symbol matching:** Inferred symbol questions default to case-sensitive `match: "exact"`. Pass `match: "prefix"` to widen.
- **Explicit endpoints:** For `module-path`, you can pass `{ intent: "module-path", from: "src/index.ts", toFile: "src/lib/Manager.ts", query: "*" }` or arrow shorthand (`src/index.ts → Manager.ts`). Unique path suffixes resolve automatically.
- **Backticks & pronouns:** Pronouns like `Who calls it?` prompt for a symbol name. Wrap literal identifiers in backticks (``Who calls `it`?``).
- **Continuation:** Repeat the original `query` with the returned `cursor`. The plugin transparently retries once if an in-flight cursor becomes stale.

---

## How Carto Works

Carto uses a two-layer hybrid architecture (see [docs/architecture.md](docs/architecture.md)):

1. **Thin ESM Host Layer (`src/index.ts`, `src/map.ts`, `src/resolve.ts`, `src/lsp.ts`):**
   Integrates with `@opencode/plugin` V2, enforcing batched per-path `ctx.permission.assert("glob" | "read", paths)` checks, cooperative `AbortSignal` cancellation, session-scoped warm graph caching, optional host `ctx.storage` persistence, and optional fail-open LSP promotion.
2. **Native Rust Core (`crates/carto-core` + `crates/carto-napi`):**
   - **JS/TS Syntax & Semantic Engine (`oxc_parser` + `oxc_semantic`):** Resolves lexical bindings, shadowing, `this`/`super` dispatch, barrel re-exports, class/interface fields, `declare module` augmentations, exported singletons, static factories, optional-chained property receivers, Vue/Svelte/JSX references, HTTP/Prisma links, and multi-file semantic queries (`definitions`, `usages`, `hierarchy`, `implementations`, `flow`).
   - **Rust-Resident LRU `GraphStore` (`store.rs`):** Retains parsed `Arc<GraphFile>` records in native memory so warm graph and ambiguity queries pass lightweight handles across N-API instead of re-marshaling ASTs.
   - **Native Scanners & Utilities:** Multi-language scanners, comment/string masking, glob/`gitignore` `NativePathFilter`, SHA-256 content/stamp hashing, `tsconfig.json`/workspace parsers, Git parsers, and UTF-8 budgeting/compaction.

---

## Reading Carto Output

### Confidence Markers

- **`D` (Direct)** — Directly observed filesystem fact: directory, subsystem, file, manifest, workspace, config, or Git-changed file.
- **`R` (Resolved)** — Statically resolved import, barrel re-export, JS/TS lexical/semantic binding, companion file, or LSP-verified hit. *(Static resolution does not guarantee runtime execution.)*
- **`H` (Heuristic)** — Scanner match, unresolved import, receiver/singleton/dynamic-property call, inferred handler/class endpoint, value-flow or unused candidate, framework/error pattern, or truncation notice. Verify `H` hits in source before refactoring.

### Output Formats

- **`default`** — Compact human- and LLM-readable lines with optional `peek` snippets and `@ dir/` prefix compaction (`compact: true`).
- **`pointer`** — Ultra-compact coordinate lines (`R src/map.ts:285:26 map ->src/config.ts:loadCartoConfig #1`).
- **`json`** — Strict UTF-8-bounded JSON with `stop`, `hits` (`file`, `line`, `col`, `kind`, `symbol`, `target`, `hop`, `conf`, `detail`), plus optional `cursor`, `routed`, `excludedTests`, `shown`, `total`, `remaining`, `suggestions`, `stats`, `coverage`, `stamp`, `stale`, `hint`, and `shards`.

### Stop Reasons & Footers

```text
STOP <complete|partial|steps|output|no_matches|invalid_scope|invalid_cursor|stale_cursor|invalid_stamp|missing_destination|file_required> [<used>/<steps>][ clipped][ results=<shown>/<total>]
```

| Footer | Meaning |
| --- | --- |
| `NEXT cursor=c_<id>[ shard=<i>/<n>][ scope=<scope>]` | More results or files remain; repeat the query with this `cursor`. |
| `STAMP s_<hash>` | Deterministic snapshot hash of visited files for `since` staleness checks. |
| `STALE <path>` | Reported when `since` or `checkStale` detects modified files. |
| `STATS dirs=<d> files=<f> hits=<h>` | Traversal counts (enabled with `stats: true`). |
| `HINT <guidance>` | Actionable next step (e.g., excluded test count, ambiguous candidate files, missing endpoint, or cycle edge counts). |

---

## Tool Reference: `carto`

### Parameters

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` (1–200 chars) | *required* | Plain question, identifier, `A → B` pair, keywords, `*`, or stack trace fragment. |
| `scope` | `string` | repo root | Repository-relative directory or single file (`/` or `\` normalized; traversal blocked). |
| `intent` | see [Intents](#intents) | inferred, else `"understand"` | Explicit search intent (`"exact"` aliases `understand` + `match: "exact"`). |
| `targetFile` | `string` (max 512) | none | Disambiguates the definition file for graph roots, `dependents`, `impact`, or `related` while keeping consumers across `scope` visible. |
| `from` | `string` (1–512) | none | Explicit source file for `module-path` or source symbol for `path`. |
| `to` | `string` (1–200) | none | Destination symbol for `path` or destination file/suffix for `module-path`. |
| `toFile` | `string` (1–512) | none | Constrains the `path` destination to one file or sets the `module-path` target file. |
| `includeTests` | `boolean` | `false` in plugin (`true` in direct `map()`) | Include test/spec files in `callers`, `usages`, `references`, `trace`, `callees`, `call-tree`, `dependents`, `impact`, `path`, `module-path`, `unused`, `unused-exports`, `health`, `modules`, `boundaries`, and `diagram`. |
| `peek` | `integer` (0–5) | `1` on bare plugin text calls (`0` otherwise) | Inline non-comment context lines around top hits (ignored in `pointer` mode). |
| `bytes` | `integer` (128–8192) | `2048` plugin text / `4096` plugin JSON / preset (`768` direct) | Strict UTF-8 response byte ceiling including footers. |
| `minBytes` | `integer` (128–8192) | `128` | Minimum response budget floor; explicit `bytes` wins. |
| `depth` | `integer` (1–8) | `8` (`path`/`module-path`), `1` (`callers`/`callees`/`references`), `3` (others) | Maximum graph traversal hops. |
| `preset` | `"tiny" \| "quick" \| "normal" \| "deep" \| "full" \| "auto"` | `"normal"` | Controls default `steps`, `bytes`, and row cap (`"auto"` enables adaptive sizing). |
| `cursor` | `string` (1–32) | none | Resume token from `NEXT cursor=...`. |
| `expression` | `string` (1–128) | none | Starting local variable or parameter for `flow`. |
| `match` | `"auto" \| "exact" \| "prefix" \| "fuzzy"` | `"auto"` (`"exact"` for symbol questions) | Identifier matching strategy. |
| `strict` | `boolean` | `false` | Require all query terms to match within a field (disables question inference). |
| `kind` | `string[]` (max 12) | all | Filter by symbol kind (`function`, `class`, `method`, `interface`, `type`, `struct`, `fn`, etc.). |
| `exported` | `boolean` | `false` | Return only exported/public declarations. |
| `ext` | `string[]` (max 12) | all supported | Restrict to specific file extensions (e.g. `["ts", "rs"]`). |
| `include` | `string[]` (max 12) | all | Repository-relative globs applied before ranking (e.g. `["src/**"]`). |
| `exclude` | `string[]` (max 12) | none | Glob patterns to exclude. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout/manifests, `1` declarations/imports, `2` declarations + imports + call hints. |
| `steps` | `integer` (1–64 discovery; 1–512 graph) | `512` (auto-expands to `16,384`) for unconfigured graphs | Traversal steps per page. Explicit `steps` overrides `preset`. |
| `signatures` | `boolean` | `false` | Append compact declaration signatures (up to 72 chars). |
| `lsp` | `boolean` | automatic for `.py`, `.go`, `.rs` target files | Supplement `references` or `callers` with authorized host LSP discovery for one symbol. |
| `format` | `"default" \| "pointer" \| "json"` | `"default"` | Output renderer. |
| `compact` | `boolean` | auto when >3 default rows | Factor out shared directory prefixes (`@ dir/`) when it saves bytes. |
| `stats` | `boolean` | `false` | Append `STATS` / JSON `coverage` diagnostics. |
| `explain` | `boolean` | `false` | Include ranking scores, permission checks, and elapsed time. Concept rows show the combined lexical and neighbor contribution as `conceptBoost` in JSON or `concept=+N` in text and pointer output. |
| `changedOnly` | `boolean` | `false` | Limit `changed-impact` roots to functions intersecting Git diff hunks. |
| `baseRef` | `string` | none | Compare `changes` or `changed-impact` against a local branch, tag, commit, or `HEAD~N`. |
| `shards` | `integer` (1–8) | `1` | Partition traversal into disjoint `NEXT cursor=...` shard briefs. |
| `offset` | `integer` (≥ 0) | `0` | Byte offset for large-file inspection. |
| `sample` | `"head" \| "tail"` | automatic | Force 32 KiB head or tail window read. |
| `since` | `string` (1–32) | none | Prior `STAMP` token for stale-file detection. |
| `checkStale` | `boolean` | `false` | Verify file content hashes and directory membership against disk. |
| `adaptive` | `boolean` | `false` | Start conservative and expand within ceilings on ambiguity. |
| `cochange` | `boolean` | auto for `related`/`impact` | Boost files frequently edited together in `git log`. |

### Intents

| Intent | Purpose |
| --- | --- |
| `understand` | Entry points, repository layout (`zoom: 0`), and key symbol declarations. |
| `concept` | Ranks identifiers, calls, used imports, synonyms and documentation by local term rarity and graph proximity. |
| `context` | Combines a ranked entry, downstream calls, HTTP and Prisma links, storage hints and direct tests. Use `to` for a resolved path. |
| `definitions` | Native `oxc` JS/TS symbol definitions across the authorized source window. |
| `usages` | Native `oxc` JS/TS references classified as `imports`, `exports`, `calls`, `constructs`, `reads`, `writes`, or `type`. |
| `hierarchy` | JS/TS explicit `extends` and `implements` relationships in both directions. |
| `implementations` | JS/TS classes and subclasses implementing or extending a target interface/class. |
| `flow` | Heuristic JS/TS value propagation across assignments, returns, and call arguments to parameters (`expression` picks the starting local/parameter). |
| `path` | Shortest resolved call chain from `query`/`from` to `to` (with handler, singleton, typed property-chain, and dynamic receiver fallbacks). |
| `call-tree` | Downstream call edges grouped by hop from the queried function. |
| `module-path` | Shortest resolved local import chain between two files (`from`/`targetFile`/`query` to `toFile`/`to`). |
| `modules` | Resolved local import and re-export edges between files. |
| `diagram` | Resolved local module edges formatted as Graphviz DOT statements (`"a" -> "b";`). |
| `boundaries` | Imports crossing top-level directories or first-level children of `src`, `lib`, `packages`, and `apps`. |
| `health` | Per-file metrics: imports, consumers, unresolved specifiers, functions, and direct calls. |
| `unused-exports` | Exported function candidates with no observed local importer in scope. |
| `history` | Up to 32 Git commits (`git log -S`) where the literal symbol's occurrence count changed in a single file (`scope`). |
| `extend` | Plugin, factory, interface, and adapter registration points. |
| `debug` | Guards, validation checks, error paths, and Git-modified files. |
| `test` | Keyword search prioritizing test suites, specs, mocks, and fixtures. |
| `dependencies` | Local modules and external packages imported by a file or folder. |
| `dependents` | Files importing or re-exporting a target file or symbol, grouped per file with line numbers (plus heuristic zoom-2 call hints). |
| `related` | Companion files (tests, specs, types, stories) and direct module neighbors. |
| `exports` | Public declarations and barrel re-exports (`query: "*"` lists all). |
| `impact` | Potentially affected consumers, call sites, and test files if a symbol or file changes. |
| `error` | Throw, `new *Error`, `Promise.reject`, `raise`, `panic!`, `Err(` origins and parsed stack trace frames. |
| `changes` | Working-tree modified/staged/untracked files from `git status` (or `baseRef` diff). |
| `architecture` | Workspaces, manifests, entry points, framework hooks, and top-level source subsystems. |
| `routes` | Express/Fastify/Hono HTTP routes, Next.js App Router files, FastAPI/Flask/Django routes, and React hooks. |
| `config` | Metadata-only discovery of recognized config, env, build, and workspace filenames without opening contents. |
| `callers` | Direct incoming calls (`new Foo()` excluded in JS/TS; use `usages` or `references` for constructions). |
| `callees` | Direct outgoing calls from a function or method. |
| `references` | Direct calls plus JS/TS callback, return, and initializer value references. |
| `trace` | Multi-hop upstream incoming calls (`hop=1` calls target, `hop=2` calls hop-1, etc.). |
| `tests` | Static mapping of direct and transitive callers located inside test files. |
| `changed-impact` | Starts from `git status` files (or diff hunks with `changedOnly: true` / `baseRef`), listing importers and transitive callers. |
| `cycles` | Cycles among resolved local value imports (excludes `import type` cycles) with edge/unresolved counts when empty. |
| `unused` | Non-exported function candidates with no observed local calls or references. |

### Presets & Budgets

| Preset | `steps` | `bytes` | Row cap | Typical Use |
| --- | ---: | ---: | ---: | --- |
| `tiny` | 10 | 384 | 6 | Quick sanity checks under very tight context |
| `quick` | 18 | 576 | 10 | Focused single-directory lookups |
| `normal` *(default)* | 24 *(512 for unconfigured graphs)* | 768 *(2048 text / 4096 JSON in plugin)* | 12 *(up to 128 at larger `bytes`)* | Everyday navigation & one-shot lookups |
| `deep` | 48 | 1536 | 24 | Multi-hop traces, module health, broader scopes |
| `full` | 64 | 2048 | 32 | Large single-page scans |
| `auto` | adaptive | adaptive | adaptive | Starts conservative and expands on ambiguity |

Unconfigured graph queries (`callers`, `callees`, `trace`, `path`, `module-path`, `cycles`, `dependents`, `usages`, `definitions`, `impact`, etc.) start at 512 steps and expand internally up to 16,384 candidates within a 16-second wall-clock bound, reusing merged session graph records across queries. Explicit `steps` or `preset` keeps its configured limit.

---

## Language Support & Limits

- **JavaScript & TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`):**
  Native Rust `oxc_parser` + `oxc_semantic` resolution of named/default/namespace imports, aliases, long & cyclic barrel re-exports, TS ESM `.js` → `.ts` remapping (relative and `tsconfig.json` `paths`/`baseUrl`/`extends`), `package.json` & `pnpm-workspace.yaml` subpath `exports`, shadowed parameters, `this`/`super` dispatch, typed property chains, `declare module` interface augmentations, exported singletons, static factories, and callable object properties. Ambiguous `export *` collisions stay unresolved (`H`).
- **Vue & Svelte (`.vue`, `.svelte`):**
  Extracts `<script>` blocks and template references ([docs/template-references.md](docs/template-references.md)) with preserved line coordinates.
- **Luau / Roblox (`.luau`, `.lua`) & GDScript / Godot (`.gd`):**
  Native scanners supporting `.luaurc` `@alias/`, Rojo `default.project.json`, `game:GetService`/`script.Parent`, `res://` via `project.godot`, `preload`/`load`/`extends`, annotations, and test/error detection.
- **Python, Go and Rust:** Tree-sitter extracts call expressions and enclosing functions. Imports and declarations still use scanners. Malformed source falls back to scanning.
- **Java, Kotlin, C/C++, C#, PHP, Ruby, Swift, Dart, Scala, Elixir:**
  Native lightweight scanners with comment/string masking, declarations, imports, and call-site heuristics. Verify `H` hits in source.
- **Unicode:** Full support for Unicode paths and non-BMP identifiers with UTF-16 column alignment matching TypeScript and LSP.

---

## Configuration & Caching

### `.carto.json`

Optional read-only project config at the repository root (symlink-guarded; cannot weaken security or budget ceilings):

```json
{
  "preset": "quick",
  "preferredDirs": ["src", "packages", "apps"],
  "exclude": ["**/*.generated.ts", "**/__snapshots__/**"],
  "entryPoints": ["bootstrap.ts", "worker.ts"],
  "languages": ["ts", "tsx"],
  "cache": {
    "enabled": true,
    "maxEntries": 256,
    "maxAgeMs": 86400000
  }
}
```

### Ignore Files & Caching

- Respects root and nested `.gitignore` and `.cartoignore` (including `!negation` and `dir/` rules) plus built-in ignores (`node_modules`, `vendor`, `dist`, `build`, `coverage`, `target`, `__pycache__`, `out`, `generated`).
- **Session caches (default):** Session-isolated file cache, merged `GraphFile` snapshot cache, Rust-resident `GraphStore`, stamp store, and negative-space ledger. Disable with `cache.enabled: false`.
- **Opt-in host persistence (`CARTO_PERSIST_INDEX=1`):** Persists SHA-256-verified syntax facts in OpenCode's plugin storage outside the repository (up to 512 slots × 64 KiB). Source reads still check host permissions and re-resolve imports per query.

---

## Security & Safety Guarantees

- **Strict read-only operation:** Never writes to repository files during hosted searches.
- **Per-path host authorization:** Batched `glob` and `read` permission checks for every inspected directory, file, config, manifest, and LSP verification target.
- **Path traversal & symlink defense:** Every resolved path is checked with `lstat` + `realpath`.
- **Hard capacity caps:** Bounded UTF-8 bytes (`128–8192`), directory batches (`2,048`), queued candidates (`400,000`), retained cursor facts (`500,000`), and JS/TS semantic windows (`16 MiB`).
- **Git hardening & fail-open integrations:** Git commands disable hooks/fsmonitor/external diffs; missing Git or unavailable host LSP providers fail open safely. LSP discovery (automatic for `callers` and `references` with a Python, Go or Rust `targetFile`, disabled by `lsp: false`) is bounded to `400 ms`, `128` sites, `16` files, and `24` probes.

---

## Benchmarks

### Six Versions on the Same Source Tree (`3.2.7` → `4.0.0` → `5.0.0` → `5.6.2` → `5.7.0` → `5.7.1`)

Measured across **12,120 searches** (5 rotated fresh Bun 1.4.5 processes × 101 searches × 4 workloads × 6 versions) on the same `5.7.1` `src/` corpus (Windows x64, Intel Core i5-11400H). All four workloads query `loadCartoConfig`.

| Workload | Metric | `3.2.7` (TS) | `4.0.0` (TS) | `5.0.0` (Rust) | `5.6.2` (Rust) | `5.7.0` (Rust) | **`5.7.1` (Rust)** | `5.7.1` vs `5.6.2` / `5.7.0` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Callers (`default`)** | First / Warm p50 / p95 | `927.1` / `217.8` / `289.3 ms` | `889.9` / `227.5` / `301.2 ms` | `97.6` / `46.4` / `61.9 ms` | `98.6` / `41.9` / `47.9 ms` | `108.7` / `41.4` / `49.4 ms` | **`30.3` / `1.59` / `2.43 ms`** | **3.3–3.6× cold · 20–26× warm** |
| **Callers (`pointer`)** | First / Warm p50 / p95 | `890.3` / `215.3` / `269.5 ms` | `930.0` / `223.6` / `341.4 ms` | `96.1` / `45.2` / `58.5 ms` | `96.7` / `39.9` / `47.5 ms` | `106.1` / `40.5` / `46.9 ms` | **`31.2` / `1.65` / `2.81 ms`** | **3.1–3.4× cold · 17–24× warm** |
| **Trace (`full`)** | First / Warm p50 / p95 | `919.5` / `220.9` / `298.0 ms` | `1,014.5` / `219.4` / `313.4 ms` | `97.8` / `46.4` / `58.0 ms` | `90.9` / `33.9` / `40.0 ms` | `120.6` / `38.9` / `44.9 ms` | **`39.2` / `1.70` / `3.17 ms`** | **2.3–3.1× cold · 13–23× warm** |
| **Dependents (`zoom: 2`)** | First / Warm p50 / p95 | `914.3` / `219.1` / `281.0 ms` | `905.1` / `214.2` / `275.6 ms` | `104.5` / `48.1` / `69.4 ms` | `94.9` / `36.3` / `43.1 ms` | `104.2` / `37.1` / `44.5 ms` | **`37.3` / `1.85` / `2.86 ms`** | **2.5–2.8× cold · 15–20× warm** |
| **Peak RSS** | Median across workloads | `298–320 MiB` | `306–326 MiB` | `181–186 MiB` | `97–100 MiB` | `98–102 MiB` | **`84–87 MiB`** | **-11% to -17% RSS (-73% vs 3.x/4.x)** |

![Carto 3.2.7, 4.0.0, 5.0.0, 5.6.2, 5.7.0 and 5.7.1: first search, warm p95, peak memory and response size](bench/versions.svg)

See [bench/versions.json](bench/versions.json) for raw per-batch timings, commit SHAs, and hardware details. To reproduce, pass six prepared checkout paths in version order to `bun run bench:versions`.

### Local Single-Process Benchmark (`bun run bench`)

Measured on `5.7.1`'s own `src/` (`26` files, `337,983` source bytes):

| Intent | First search | Warm median / p95 / p99 | Response | Payload reduction |
| --- | ---: | ---: | ---: | ---: |
| `trace` | `80.79 ms` | `3.04` / `5.05` / `7.29 ms` | `258 B` (~65 tok) | **99.92%** |
| `callers` | `8.73 ms` | `3.00` / `4.76` / `6.41 ms` | `195 B` (~49 tok) | **99.94%** |
| `dependents` | `7.99 ms` | `3.19` / `5.33` / `7.61 ms` | `143 B` (~36 tok) | **99.96%** |

![Median and 95th-percentile warm latency and maximum response size for trace, callers, and dependents queries.](bench/results.svg)

### Competitive Comparison (`bun run bench:compare` & `bun run bench:accuracy`)

- **Accuracy (`bun run bench:accuracy`):** **Precision `1.00`, Recall `1.00`** across **210** labeled TypeScript call-site examples (aliases, barrels, namespaces, typed arrows, shadowing, callbacks, constructs, lookalikes).
- **Context size:** **194–258 bytes** per resolved query vs `177–264 KiB` for `grep` + `read` (**782×–1,360× smaller**).
- **Latency:** Warm Carto `trace` (`2.91 ms` median / `5.04 ms` p95), `callers` (`3.36 ms` / `7.21 ms`), and semantic `usages` (`13.21 ms` / `16.43 ms`) all outpace spawning `rg` (`21.57 ms` / `25.68 ms` — **6.4×–7.4× faster**) and are **~700×–800× faster** than `ts.createProgram` (`2,337 ms` median).

![Call-site precision, recall, and F1 comparison across Carto, TypeScript compiler API, regex call search, and ripgrep.](bench/compare-accuracy.svg)

![Context payload size in UTF-8 bytes comparing Carto, ripgrep, grep-plus-read, and full src dump.](bench/compare-context.svg)

![Median and 95th-percentile query latency comparing Carto, ripgrep CLI, and TypeScript compiler API.](bench/compare-latency.svg)

---

## Upgrading & Rollback

### Upgrading to `5.7.1`

1. Update: `bun add opencode-carto@5.7.1` (or `npm install opencode-carto@5.7.1`).
2. Keep a single `opencode-carto` entry in `opencode.json`, reload OpenCode (`/reload`), and start a fresh session.
3. No `typescript` runtime dependency or manual cache cleanup is needed (`CARTO_PERSIST_INDEX=1` invalidates older schemas automatically).
4. **Notable defaults in `5.7.x`:** OpenCode tool calls default to `2048` text bytes / `4096` JSON bytes and exclude test files from production graph queries unless `includeTests: true` is passed.

### Testing a Local Source Checkout

Build with `bun install --frozen-lockfile && bun run build`, then point `opencode.json` at the absolute path to the checkout directory:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-carto",
      "options": { "guidance": "balanced" }
    }
  ]
}
```

### Rolling Back

Pin `opencode-carto@5.6.2` (or `4.0.0` for the pure-JS fallback), reload OpenCode, and start a new session.

---

## Compatibility

| `opencode-carto` | `@opencode/plugin` | Runtime & Platforms |
| --- | --- | --- |
| `5.7.1` | `2.6.2` | Node 20+ / Bun 1.4.5 (all 8 prebuilt native Rust targets; modular `fastGraphMap`, compiled Rust graph snapshots, snapshot-ID handles, 4-thread parallel disk batch parsing, zero-callback native matching) |
| `5.7.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (all 8 prebuilt native Rust targets; one-shot `usages`/`trace`/`dependents` routing, typed & dynamic injected-receiver paths, `from`/`includeTests`, generous defaults) |
| `5.6.x` | `2.6.2` | Node 20+ / Bun 1.4.5 (all 8 prebuilt native Rust targets; `context`, typed dispatch/events, HTTP/Prisma, LSP discovery, Git diff review) |
| `5.4.0–5.5.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (all 8 prebuilt native Rust targets; targeted 128 KiB discovery, definition suggestions, ranking & pagination) |
| `5.1.0–5.3.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt Rust binaries; Luau & GDScript, Git security hardening, adoption hooks & skill) |
| `5.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (first native Rust `oxc` core; Windows x64 & Linux x64 prebuilts) |
| `4.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (pure JS + `typescript@6.0.3`) |
| `3.x` | `2.6.x` | Node 20+ / Bun 1.4+ |

### Supported Prebuilt Native Platforms

| Platform | Rust Target Triple | Bundled Binary |
| --- | --- | --- |
| Windows x64 (`win32-x64`) | `x86_64-pc-windows-msvc` | `native/carto.win32-x64-msvc.node` |
| Windows ARM64 (`win32-arm64`) | `aarch64-pc-windows-msvc` | `native/carto.win32-arm64-msvc.node` |
| Linux x64 glibc (`linux-x64-gnu`) | `x86_64-unknown-linux-gnu` | `native/carto.linux-x64-gnu.node` |
| Linux ARM64 glibc (`linux-arm64-gnu`) | `aarch64-unknown-linux-gnu` | `native/carto.linux-arm64-gnu.node` |
| Linux x64 musl / Alpine (`linux-x64-musl`) | `x86_64-unknown-linux-musl` | `native/carto.linux-x64-musl.node` |
| Linux ARM64 musl / Alpine (`linux-arm64-musl`) | `aarch64-unknown-linux-musl` | `native/carto.linux-arm64-musl.node` |
| macOS Apple Silicon (`darwin-arm64`) | `aarch64-apple-darwin` | `native/carto.darwin-arm64.node` |
| macOS Intel (`darwin-x64`) | `x86_64-apple-darwin` | `native/carto.darwin-x64.node` |

---

## Troubleshooting

- **Missing native addon error:** Prebuilt binaries cover all 8 platforms above. On other targets, build from source with `bun run build:native` (Rust stable) or pin `opencode-carto@4.0.0`.
- **Tool not visible / `Carto tool name already in use`:** Keep a single `opencode-carto` entry in `opencode.json` and run `/reload`.
- **Need test callers included:** Pass `includeTests: true` or use `intent: "tests"`.
- **Empty `module-path` or `path`:** Check the returned `HINT` — Carto reports which endpoint was missing, resolved source/target files, or dynamic receiver hints.
- **`STOP stale_cursor` or `STOP invalid_cursor`:** The OpenCode plugin retries a stale cursor once automatically; if repeated edits occur, restart without `cursor`.

---

## Development & Building from Source

Requires **Rust stable** (`cargo` / `rustc`), **Bun 1.4.5+**, and **Node 20+**.

```bash
bun install --frozen-lockfile
bun run build:native      # compiles crates/carto-napi -> native/carto.<platform>.node
bun run build             # builds native addon + dist/index.js + dist/*.d.ts
bun run test:rust         # runs cargo test --workspace
bun run release:check     # test:rust + lint + format:check + typecheck + build + bun test + bench:accuracy
bun run release:verify    # release:check + packs & installs tarball + runs installed tests
node bench/smoke.mjs      # packs, installs, and verifies Node.js N-API loading
bun run bench             # local warm/cold latency + RSS benchmark
bun run bench:compare     # accuracy, payload, and latency comparison charts
bun run bench:versions    # cross-version comparison across prepared checkouts
bun run bench:scale       # 10,000-file traversal + 100,000-module synthetic path benchmark
```

Further documentation:
- [docs/architecture.md](docs/architecture.md) — Rust workspace, N-API bridge, `GraphStore`, and OpenCode host boundary.
- [docs/context.md](docs/context.md) · [docs/dispatch.md](docs/dispatch.md) · [docs/http.md](docs/http.md) · [docs/prisma.md](docs/prisma.md) · [docs/template-references.md](docs/template-references.md)
- [docs/quality.md](docs/quality.md) · [docs/workload.md](docs/workload.md) · [CHANGELOG.md](CHANGELOG.md)

---

## License

MIT — see [LICENSE](LICENSE).
