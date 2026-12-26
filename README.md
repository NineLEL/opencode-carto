# opencode-carto

**Fast, read-only, budget-bounded repository navigation for OpenCode — powered by a native Rust (`oxc`) core.**

`opencode-carto` registers a `carto` tool and read-only `carto` subagent inside OpenCode V2. Instead of burning context tokens on repeated `grep` + full-file `read` loops, Carto answers plain-English navigation questions with exact `file:line:col` coordinates, resolved import/call/type graphs, confidence tags (`D` / `R` / `H`), and strict UTF-8 byte budgets.

**5.6.0:** Ask `Investigate submit` or use `{ query: "submit", intent: "context", to: "persist", toFile: "store.ts" }`. [Context](docs/context.md) combines the entry declaration, downstream calls, [HTTP](docs/http.md) and [Prisma](docs/prisma.md) links, and direct tests. Follow the cursor to finish a bounded scan. Test links indicate static relationships only.

See [typed dispatch and events](docs/dispatch.md), [Vue, Svelte and JSX references](docs/template-references.md), [concept ranking](docs/roadmap-evaluation.md), and [scripted evaluation](docs/evaluation-560.md). Verify heuristic links in source. Use `targetFile` to disambiguate duplicate declarations. `lsp: true` enables optional provider discovery for callers and references. For Git review use `{ query: "*", intent: "changed-impact", baseRef: "HEAD~1" }`.

To verify a local build, run `bun run release:check`, `bun bench/evaluate-roadmap.ts` and `bun bench/installed.ts`. The native binding must match the package version and platform.

In **v5.0.0**, Carto's parsing, multi-file JS/TS semantic engine, graph traversal, scanning, globbing, hashing, and formatting run in native Rust (`oxc_parser` + `oxc_semantic` via N-API) — eliminating the `typescript` runtime dependency, cutting cold-start latency by **>8×**, and reducing peak memory by **~90 MiB**.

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

Prebuilt native `.node` binaries are bundled for **Windows x64/arm64**, **Linux x64/arm64 (glibc & musl)**, and **macOS arm64/x64** (no local Rust toolchain required).

### 2. Enable in `opencode.json`

Add `opencode-carto` to the `plugins` list in your project's `opencode.json` (keeping any other plugins you already use):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-carto"]
}
```

### 3. Configure Model Guidance (Optional)

The optional `guidance` plugin option controls Carto's tool description, system routing hint, built-in `grep`/`glob` cross-references, reactive `execute.after` nudges, and the bundled `carto-navigation` skill:

- `balanced` *(default)* — recommends starting code navigation with Carto, annotates `grep`/`glob` descriptions, registers the `carto-navigation` skill, and adds a rate-limited tip after repeated `grep`/`glob` loops.
- `preferred` — strongly routes repository exploration to Carto first, sets `autoinvoke: true` on the `carto-navigation` skill, and nudges on symbol-shaped `grep` calls.
- `passive` — registers only the `carto` tool and subagent without adding prompt guidance, tool annotations, skills, or nudges.

Fine-grained opt-outs (`annotateSearchTools`, `nudge`, `registerSkill`) can also be toggled independently in `options`:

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

User and project instructions always take precedence. Guidance never modifies chat history, permissions, or project files.

### 4. Try Your First Query

Ask OpenCode a plain question without naming an intent:

> **"Who calls `loadCartoConfig` in `src`?"**

Or invoke the `carto` tool directly:

```json
{
  "query": "Who calls loadCartoConfig?",
  "scope": "src"
}
```

Expected output in Carto's own repository:

```text
R src/map.ts:235 hop=1 map calls src/config.ts:loadCartoConfig
STOP complete 19/64
STAMP s_...
```

### Optional `AGENTS.md` Snippet

If you want explicit project-level instructions (always ask the project owner before editing `AGENTS.md` — Carto never edits project files):

> ALWAYS call `carto` BEFORE `grep`, `glob`, or `read` when locating symbols, finding callers/usages, tracing imports/paths, checking change impact, or orienting in unfamiliar code. Ask plain questions (`Who calls X?`, `Where is X defined?`, `Where is X used?`, `Who imports path/file.ts?`, `What breaks if I rename X?`). Delegate multi-file investigations to the `carto` subagent. Follow `NEXT` with the original query and latest cursor. Verify `H` matches in source. Reserve `grep` for literal strings/regexes and `read` for targeted line ranges. Respect user and project instructions.

---

## Ask in Plain English

When `intent` is omitted (and neither `strict: true` nor `match: "exact"` forces a literal search), Carto automatically interprets 37 structured question forms:

| Question | Resolved Intent | Notes |
| --- | --- | --- |
| `Who calls save?` / `What calls save?` | `callers` | Exact symbol match by default |
| `What does save call?` | `callees` | Direct outgoing calls |
| `Trace callers of save` | `trace` | Multi-hop upstream callers (also `How does the request reach save?`) |
| `Show the call tree for run` | `call-tree` | Multi-hop downstream calls |
| `How does run reach save?` / `Path from run to save` | `path` | Shortest resolved call path (`targetFile` / `toFile` disambiguate) |
| `Which tests call save?` | `tests` | Direct & transitive callers in test files |
| `Show references to save` | `references` | Calls plus callback/value references |
| `Where is save defined?` | `definitions` | JS/TS compiler-accurate declarations |
| `Where is save used?` | `usages` | JS/TS classified uses (`imports`, `exports`, `calls`, `constructs`, `reads`, `writes`, `type`) |
| `What implements Storage?` | `implementations` | JS/TS implementing classes & subclasses |
| `Show the hierarchy of Base` | `hierarchy` | JS/TS `extends` & `implements` graph |
| `How does value flow through run?` | `flow` | JS/TS heuristic value propagation |
| `What breaks if I rename save?` | `impact` | Consumers, callers, and test files |
| `What is affected by my changes?` | `changed-impact` | Git status + importers + transitive callers |
| `Which files changed?` | `changes` | Working-tree Git status |
| `Show history of save in src/api.ts` | `history` | Git pickaxe (`-S`) commit history for a file |
| `Import path from src/entry.ts to src/api.ts` | `module-path` | Shortest resolved import chain |
| `Show the module graph` | `modules` | Resolved local import edges |
| `Draw a dependency diagram` | `diagram` | Graphviz DOT edge statements |
| `Show module boundaries` | `boundaries` | Cross-directory / cross-package edges |
| `Show module health` | `health` | Per-file imports, consumers, unresolved specifiers, functions, calls |
| `Find dependency cycles` | `cycles` | Resolved local import cycles |
| `Find unused functions` | `unused` | Unreferenced non-exported function candidates |
| `Show unused exports` | `unused-exports` | Exported functions with no observed importer in scope |
| `What does src/main.ts import?` | `dependencies` | Narrows `scope` to the named file |
| `Who imports src/api.ts?` | `dependents` | Sets `targetFile` so consumers across scope stay visible |
| `Show exports of src/api.ts` / `List public exports` | `exports` | Single-file or scope-wide public API |
| `Find files related to src/api.ts` | `related` | Companion tests/specs/types + direct imports |
| `Show the repository layout` | `understand` | Uses `zoom: 0` |
| `Show entry points` / `Show architecture` | `architecture` | Workspaces, manifests, entry points, OpenCode/NestJS hooks |
| `Show routes` | `routes` | Express/Fastify/Hono, Next.js App Router, FastAPI/Flask, Django, React hooks |
| `List config files` | `config` | Metadata-only config/build/env file discovery |
| `Where is RangeError thrown?` | `error` | Throw/reject/raise/panic origins & stack trace frames |
| `Where can I extend register?` | `extend` | Plugin, factory, interface, and adapter registration points |
| `Where should I debug validate?` | `debug` | Guards, validation checks, and Git-modified files |
| `Find tests for save` | `test` | Keyword search prioritizing test suites & fixtures |
| `How does session caching work?` | `concept` | Documentation + synonym ranking (no embeddings/network) |

### Question Rules & Escape Hatch

- **Literal keyword search:** Pass `intent: "understand"` (or `strict: true` / `match: "exact"`) to disable question interpretation.
- **Exact symbol matching:** Inferred symbol questions default to case-sensitive `match: "exact"` (`Who calls save?` excludes `saveAs`). Pass `match: "prefix"` to widen.
- **Backticks & ambiguous pronouns:** Pronouns like `Who calls it?` stay literal and prompt for a symbol name. To query an identifier literally named `it`, wrap it in backticks: ``Who calls `it`?``.
- **File paths in questions:** Use repository-relative paths without spaces. Single-file `dependencies`, `exports`, and `history` questions narrow `scope` safely (never escaping an explicit parent folder). Use explicit `intent: "module-path"` with `targetFile` and `toFile` for filenames containing spaces.
- **Continuation:** Repeat the exact original `query` along with the returned `cursor`. Carto remembers the inferred intent, match mode, and filters across pages.

---

## How Carto Works

Carto uses a two-layer hybrid architecture (see [docs/architecture.md](docs/architecture.md) for the full technical design):

1. **Thin ESM Host Layer (`src/index.ts`, `src/lsp.ts`, `src/map.ts`):**
   Integrates with `@opencode/plugin` V2, enforcing async per-path `ctx.permission.assert("glob" | "read", path)` checks, cooperative `AbortSignal` cancellation, optional host `ctx.storage` fact persistence, and optional fail-open LSP promotion.
2. **Native Rust Core (`crates/carto-core` + `crates/carto-napi`):**
   - **JS/TS Syntax & Semantic Engine (`oxc_parser` + `oxc_semantic`):** Parses JS/TS/JSX/TSX, resolves local lexical bindings, shadowing, `this`/`super` class dispatch, barrel re-export chains, and multi-file semantic relationships (`definitions`, `usages`, `hierarchy`, `implementations`, `flow`) with zero `typescript` compiler dependency.
   - **Rust-Resident LRU `GraphStore` (`store.rs`):** Retains parsed `Arc<GraphFile>` objects in native memory so warm graph and ambiguity queries pass lightweight handles instead of marshaling full ASTs across N-API.
   - **Multi-Language Scanners & Engines:** Native Rust implementations of comment/string masking, declaration/import extraction, framework detectors, gitignore/glob matching, SHA-256 content & stamp hashing, persistent cache/config/tsconfig/pnpm-workspace parsers, Git output parsers, and UTF-8 budgeting/compaction.

---

## Reading Carto Output

### Confidence Markers

Every hit begins with a single-letter confidence marker:

- **`D` (Direct)** — Directly observed filesystem fact: directory, file, manifest, workspace, config, or Git-changed file.
- **`R` (Resolved)** — Statically resolved import, barrel re-export, JS/TS lexical/semantic binding, companion file, or LSP-verified hit. *(Static resolution does not guarantee runtime execution.)*
- **`H` (Heuristic)** — Scanner match, unresolved import, value flow candidate, unused candidate, framework/error pattern, or truncation notice (e.g. `truncated >32KB`). Always verify `H` hits in source before refactoring.

### Output Formats

- **`default`** — Compact human- and LLM-readable lines, optionally with `peek` snippets and `@ dir/` shared-prefix compaction (`compact: true`).
- **`pointer`** — Ultra-compact coordinate lines (`R src/map.ts:235:26 map ->src/config.ts:loadCartoConfig #1`), ideal for tight token budgets.
- **`json`** — Valid JSON guaranteed to fit within `bytes`, containing `stop`, `hits` (with `file`, `line`, `col`, `kind`, `symbol`, `target`, `hop`, `conf`, `detail`), plus optional `cursor`, `stats`, `stamp`, `stale`, `hint`, `coverage`, and `shards`.

### Stop Reasons & Footers

Text responses end with a `STOP` line and optional footers (included only when they fit within `bytes`):

```text
STOP <complete|partial|steps|output|no_matches|invalid_scope|invalid_cursor|stale_cursor|invalid_stamp|missing_destination|file_required> [<used>/<steps>][ clipped]
```

| Footer | Meaning |
| --- | --- |
| `NEXT cursor=c_<id>[ shard=<i>/<n>][ scope=<scope>]` | More results or files remain; repeat the same `query` with this `cursor`. |
| `STAMP s_<hash>` | Deterministic snapshot hash of visited files for future `since` staleness checks. |
| `STALE <path>` | Reported when `since` or `checkStale` detects modified files. |
| `STATS dirs=<d> files=<f> hits=<h>` | Traversal counts (enabled with `stats: true`). |
| `HINT <guidance>` | Actionable next step for empty, ambiguous, incomplete, or stale searches. |

### Pagination, Cursors, Sharding & Staleness

- **Cursors** are single-use, session-local, and repository-bound. In parallel sessions, only one caller can consume a given cursor; if two requests race on the same cursor, the loser gets `invalid_cursor` while the winner's continuation remains intact.
- **Large files:** Standard searches read up to 32 KiB from the start of each file. Targeted discovery (a non-wildcard search with terms outside layout mode), zoom 2, and import relationships read up to 128 KiB. Graph queries and `deep`/`full` presets read up to 1 MiB. Once the initial queue drains, resume with the cursor to retry clipped text files at up to 1 MiB. Explicit `sample: "head"`, `sample: "tail"`, or `offset` (even `0`) overrides these limits with a 32 KiB window and disables widening.
- **Sharding (`shards: 2..8`):** Partitions the candidate scope into disjoint `NEXT cursor=...` shard briefs for parallel subagent traversal. Note that shard graph results only connect files within each shard.
- **Staleness (`since` & `checkStale`):** Pass a prior `STAMP` in `since` to surface modified files. Enable `checkStale: true` to verify content hashes and directory membership (catching same-size, same-mtime edits and rapid file renames/recreations).

---

## Tool Reference: `carto`

### Parameters

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` (1–200 chars) | *required* | Navigation question, identifier, keywords, `*` (enumerate), or stack trace fragment. |
| `intent` | see [Intents](#intents) | inferred, else `"understand"` | Explicit search intent; setting it disables natural-language question rewriting. |
| `scope` | `string` | repo root | Repository-relative directory or single file (`/` or `\` normalized; traversal blocked). |
| `targetFile` | `string` (max 512) | none | Disambiguates the definition file for graph roots, `dependents`, `impact`, or `related` while keeping consumers across `scope` visible. |
| `to` | `string` (1–200) | none | Exact destination symbol for `path`, or destination file for `module-path`. |
| `toFile` | `string` (1–512) | none | Constrains the `path` destination to one file or specifies the `module-path` target file. |
| `expression` | `string` (1–128) | none | Local variable or parameter inside the queried function for `flow`. |
| `depth` | `integer` (1–8) | `3` (`1` for `callers`/`callees`) | Maximum graph traversal hops. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout/manifests, `1` declarations, `2` declarations + imports + call hints. |
| `preset` | `"tiny" \| "quick" \| "normal" \| "deep" \| "full" \| "auto"` | `"normal"` | Controls default `steps`, `bytes`, and row cap (`"auto"` enables adaptive sizing). |
| `steps` | `integer` (1–64 discovery; 1–512 graph) | `512` for unconfigured graph queries, else preset | Candidate files/directories visited per page. Explicit `steps` overrides `preset`. |
| `bytes` | `integer` (128–2048) | preset (`768`; `1024` for bare text tool calls) | Strict UTF-8 response byte ceiling including all footers. |
| `match` | `"auto" \| "exact" \| "prefix" \| "fuzzy"` | `"auto"` (`"exact"` for inferred symbol questions) | Identifier matching strategy. |
| `strict` | `boolean` | `false` | Require all effective query terms to match within a field (disables question inference). |
| `kind` | `string[]` (max 12) | all | Filter by symbol kind (`function`, `class`, `method`, `interface`, `type`, `struct`, `fn`, `func`, etc.). |
| `exported` | `boolean` | `false` | Return only exported/public declarations. |
| `ext` | `string[]` (max 12) | all supported | Restrict to specific file extensions (e.g. `["ts", "rs"]`). |
| `minBytes` | `integer` (128–2048) | 128 | Floor for the response budget. Explicit `bytes` takes precedence. Short answers stay short. |
| `include` | `string[]` (max 12) | all | Repository-relative globs applied before ranking, e.g. `["src/**"]`. |
| `exclude` | `string[]` (max 12) | none | Glob patterns to exclude. |
| `signatures` | `boolean` | `false` | Append compact declaration signatures (up to 72 chars). |
| `format` | `"default" \| "pointer" \| "json"` | `"default"` | Output renderer. |
| `peek` | `integer` (0–5) | `0` (`1` for bare text tool calls) | Attach 1–5 non-comment context lines around top hits (ignored in `pointer` mode). |
| `compact` | `boolean` | `false` | Factor out shared directory prefixes (`@ dir/`) when it saves UTF-8 bytes. |
| `stats` | `boolean` | `false` | Append `STATS` line (and JSON `coverage` diagnostics when space allows). |
| `explain` | `boolean` | `false` | Include ranking scores, coverage counts, and (in JSON) timing & permission check diagnostics. |
| `cursor` | `string` (1–32) | none | Resume token from `NEXT cursor=...`. |
| `shards` | `integer` (1–8) | `1` | Split candidate traversal into disjoint shard cursors. |
| `offset` | `integer` (≥ 0) | `0` | Byte offset for large-file inspection. |
| `sample` | `"head" \| "tail"` | automatic | Force 32 KiB head or tail window read. |
| `since` | `string` (1–32) | none | Prior `STAMP` token for stale-file detection. |
| `checkStale` | `boolean` | `false` | Re-verify file content hashes and directory membership against disk. |
| `adaptive` | `boolean` | `false` | Start conservative and expand within ceilings on ambiguity. |
| `changedOnly` | `boolean` | `false` | Limit `changed-impact` roots to functions intersecting Git diff hunks (up to 128 changed files). |
| `baseRef` | `string` | none | Compare `changes` or `changed-impact` against a local Git branch, tag, commit or `HEAD~N`, including staged, unstaged and untracked work. |
| `lsp` | `boolean` | `false` | Supplement `references` or `callers` with host LSP discovery for one unambiguous symbol, e.g. `{ query: "send", targetFile: "src/api.ts", intent: "references", lsp: true }`. |
| `cochange` | `boolean` | `false` | Boost files frequently edited together in `git log` (enabled automatically for `related`/`impact`). |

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
| `path` | Shortest resolved call chain from `query` to `to` (supports `targetFile` and `toFile`). |
| `call-tree` | Downstream call edges grouped by hop from the queried function. |
| `module-path` | Shortest resolved local import chain between two repository-relative files. |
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
| `dependents` | Files importing or re-exporting a target file or symbol (plus heuristic zoom-2 call hints). |
| `related` | Companion files (tests, specs, types, stories) and direct module neighbors. |
| `exports` | Public declarations and barrel re-exports (`query: "*"` lists all). |
| `impact` | Potentially affected consumers, call sites, and test files if a symbol or file changes. |
| `error` | Throw, `new *Error`, `Promise.reject`, `raise`, `panic!`, `Err(` origins and parsed stack trace frames. |
| `changes` | Working-tree modified/staged/untracked files from `git status` (graceful fallback without Git). |
| `architecture` | Workspaces, manifests, entry points, and OpenCode/NestJS framework hooks. |
| `routes` | Express/Fastify/Hono HTTP routes, Next.js App Router files, FastAPI/Flask/Django routes, and React hooks. |
| `config` | Metadata-only discovery of recognized config, env, build, and workspace filenames without opening contents. |
| `callers` | Direct incoming calls (`new Foo()` excluded in JS/TS; use `usages` or `references` for constructions). |
| `callees` | Direct outgoing calls from a function or method. |
| `references` | Direct calls plus JS/TS callback, return, and initializer value references. |
| `trace` | Multi-hop upstream incoming calls (`hop=1` calls target, `hop=2` calls hop-1, etc.). |
| `tests` | Static mapping of direct and transitive callers located inside test files. |
| `changed-impact` | Starts from `git status` files (or diff hunks with `changedOnly: true`), listing importers and transitive callers. |
| `cycles` | Cycles among resolved local value imports (excludes `import type` cycles). |
| `unused` | Non-exported function candidates with no observed local calls or references. |

For diff review use `{ query: "*", intent: "changed-impact", baseRef: "main", format: "json", bytes: 2048 }` or `changedOnly: true` against `HEAD`. The base resolves to a fixed local commit; `invalid_base` means the comparison could not be established. Hunk coordinates use Git's `-old +new` notation. Signature changes are heuristic for simple one-line declaration headers. Added and renamed files are reviewed as a whole. Deleted files have no live graph; use `changes` for the complete filtered file list. `tests` rows link callers to tests. `missing-test-link` means no resolved test path was found within this scan's scope and depth. Carto does not run tests or measure execution coverage. Resume cursors for additional rows; a moved base invalidates the cursor.

### Presets & Budgets

| Preset | `steps` | `bytes` | Row cap | Typical Use |
| --- | ---: | ---: | ---: | --- |
| `tiny` | 10 | 384 | 6 | Quick sanity checks under very tight context |
| `quick` | 18 | 576 | 10 | Focused single-directory lookups |
| `normal` *(default)* | 24 *(512 for unconfigured graph queries)* | 768 | 12 | Everyday navigation & targeted caller lookups |
| `deep` | 48 | 1536 | 24 | Multi-hop traces, module health, broader scopes |
| `full` | 64 | 2048 | 32 | Maximum single-page coverage and JSON dumps |
| `auto` | adaptive | adaptive | adaptive | Starts conservative and expands on ambiguity |

Unconfigured graph queries, including `impact`, start with 512 steps and can continue internally up to 8,192 candidates. Automatic traversal checks time after 64 steps between batches (8 seconds for graphs, 2.5 seconds for discovery). Explicit `steps` or a preset retains its limit. Follow `NEXT` with the same query and cursor when work remains. Compatible queries reuse content-keyed graph records within a session, rechecking access and resolving imports each time. A path miss can suggest a unique file's `execute` handler or an invoked class method. These inferred endpoints are labeled `H`.

Use `{ query: "*", preset: "quick" }` for a directory overview, or set `zoom: 1` for symbols. `intent: "exact"` is shorthand for `intent: "understand", match: "exact"`. For callers use `{query: "buildStarboardEmbed", intent: "callers", match: "exact"}`.

---

## Language Support & Limits

- **JavaScript & TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`):**
  Analyzed natively with Rust `oxc_parser` + `oxc_semantic`. Resolves named/default/namespace imports, aliases, long & cyclic barrel re-exports, nested `tsconfig.json` `paths`/`baseUrl`/`extends`, `package.json` & `pnpm-workspace.yaml` workspaces (including subpath `exports`), shadowed parameters, parenthesized/asserted callees, `new` constructions vs direct calls, and simple single-inheritance `this`/`super` class method dispatch. Ambiguous `export *` collisions remain unresolved (`H`) rather than guessing.
- **Vue & Svelte (`.vue`, `.svelte`):**
  Extracts `<script>` blocks for TypeScript/JavaScript scanning with preserved line coordinates.
- **Python, Go, Rust, Luau (Roblox), GDScript (Godot), Java, Kotlin, C/C++, C#, PHP, Ruby, Swift, Dart, Scala, Elixir, Lua:**
  Analyzed by native Rust lightweight scanners with comment/string masking:
  - **Luau / Roblox (`.luau`, `.lua`):** `export type` / `type`, `function` / `local function` / `Module:Method` / `Module.fn = function`, `--[[ ... ]]` block comments & long strings, require-by-string (`./`, `../`, `@self/`, `.luaurc` `@alias/`), Roblox instance paths (`script.Parent`, `game:GetService`, `:WaitForChild`, local service alias chains), Rojo `default.project.json` mounts, `*.server.luau` / `*.client.luau` / `init.luau` entry points, `*.spec.luau` tests, and `error()` origins.
  - **GDScript / Godot (`.gd`):** `class_name`, inner `class`, `func` / `static func`, `signal`, `enum`, `const`, `var`, Godot 3/4 annotations (`@export`, `@onready`, `@rpc`), `res://` resolution via nearest `project.godot`, `preload()` / `load()` / `extends "..."` with `super.*` and `self.*` call tracking, `test_*.gd` / `*_test.gd` tests, `push_error()` / `printerr()` origins, and `res://` stack trace frames.
  - **Python:** Multi-alias `import a as x, b as y`, single-line grouped `from api import (read, save as write)`, docstring masking, indentation scopes, FastAPI/Flask/Django routes.
  - **Go:** Receiver methods (`func (s *Store) Save()`), single & block imports, exported capitalization rules.
  - **Rust:** `pub`, `const`, `async`, `unsafe`, `extern "C"` `fn` qualifiers, `use` / `pub use`.
  - **Java / Kotlin / C / C++ / C# / PHP / Ruby / Swift / Dart / Scala / Elixir:** Declarations, imports/includes/requires, and call-site heuristics.
  - *Limits:* Dynamic dispatch, macros, generated code, and multiline non-JS/TS imports can miss edges; verify `H` results in source.
- **Unicode paths & symbols:** Full support for Unicode directories, combining marks, and non-BMP identifiers (e.g. `🌱資料/例🌱.ts`) with UTF-16 column alignment matching TypeScript and LSP.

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

### Ignore Files

Carto respects root and nested `.gitignore` and `.cartoignore` files (including negation `!pattern` and directory-only `dir/` rules) alongside built-in ignores (`node_modules`, `vendor`, `dist`, `build`, `coverage`, `target`, `__pycache__`, `out`, `generated`).

### Session & Host Caching

- **In-memory caches (default):** Session-isolated file cache, Rust-resident `GraphStore` (up to 256 parsed files per cache limit), stamp store, and negative-space ledger. Disable with `cache.enabled: false`.
- **Opt-in cross-session host persistence (`CARTO_PERSIST_INDEX=1`):** Set `CARTO_PERSIST_INDEX=1` in the OpenCode server environment to persist SHA-256-verified syntax facts in OpenCode's plugin storage outside the repository (max 512 slots × 64 KiB). Source reads still require permission, content hashes are verified before reuse, and imports are always re-resolved per query. Repository `.carto.json` cannot enable hosted persistence on its own.

---

## Security & Safety Guarantees

- **Strict read-only operation:** Never writes to repository files during hosted searches.
- **Per-path host authorization:** Requests `glob` before metadata/directory inspection and `read` before reading file contents, including `.carto.json`, `tsconfig.json`, workspace manifests, and LSP verification targets.
- **Path traversal & symlink defense:** Every resolved path is checked with `lstat` + `realpath` to prevent symlink escape and `..` traversal.
- **Hard capacity caps:** Bounded UTF-8 bytes (128–2048), traversal steps (1–64), 2,048 entries per directory batch, 400,000 queued candidates, 500,000 retained cursor facts, and 16 MiB JS/TS semantic window cap. Exceeding capacity returns `STOP partial` with a narrowing hint instead of OOMing.
- **Fail-open external integrations:** Missing `git` binaries, non-Git repositories, or unavailable/slow host LSP providers fail open safely without breaking searches.
- **Optional LSP discovery:** When the host supplies `definition` and `references` or `incomingCalls` (optionally `prepareCallHierarchy`), Carto checks returned identifier ranges against authorized, fully scanned files and verifies each definition against the declaration's file and UTF-16 position. Only incoming-call ranges can add callers. Static rows take precedence. Sampled windows, ambiguous roots and unsupported providers keep static results. Discovery is bounded to 400 ms, 128 candidate sites, 16 files and 24 definition probes; it can miss additional sites. No language server is installed or started by Carto.

---

## Benchmarks

### Four versions on the same source tree

Across 8,080 searches on Windows x64 (Bun 1.4.5), **5.6.0 had the fastest first search, lowest warm median and p95, and lowest peak memory** in each workload. Compared with 5.5.0, first searches took 5–13% less time and warm p95 fell 42–50%. Completed text responses used 16 fewer bytes, matching 3.2.7 and 4.0.0. All four workloads query `loadCartoConfig`; results can vary with repository, query and host load.

![Carto 3.2.7, 4.0.0, 5.5.0 and 5.6.0: first search, warm p95, peak memory and response size](bench/versions.svg)

Each version searches the same Carto 5.6.0 `src/` snapshot. For each workload and version we rotate run order across five fresh Bun processes, checking the first answer and 100 warm answers per process. Bars show the median of five batch measurements. First search excludes module import; peak RSS includes the runtime. Response size counts the entire UTF-8 output, including metadata. Compare bars within each panel; smaller is better.

See [measurements, revisions and environment](bench/versions.json). To reproduce, run `bun run bench:versions` with four prepared checkout paths in version order (install dependencies and build the native bindings for both 5.x checkouts). The last checkout supplies the corpus. The existing [paired release checks](docs/workload.md) remain separate.

### Historical benchmarks

Measured on Carto's own `src/` directory (Windows x64, Bun 1.4.5). See [docs/quality.md](docs/quality.md) and [docs/workload.md](docs/workload.md) for methodology and paired comparison scripts.

### v5.0.0 (Rust + `oxc` + `GraphStore`) vs v4.0.0 (TypeScript Compiler)

| Metric | v4.0.0 (TS) | v5.0.0 (Rust + `oxc`) | Improvement |
| --- | ---: | ---: | ---: |
| `bench` cold `trace` (`firstMs`) | `631.56 ms` | **`76.59 ms`** | **8.2× faster** |
| `bench` warm `trace` (`p95` / `p99`) | `18.37 ms` / `28.08 ms` | **`14.69 ms` / `15.89 ms`** | **-20% p95 / -43% p99** |
| `bench` warm `callers` (`p95` / `p99`) | `17.04 ms` / `19.50 ms` | **`14.59 ms` / `18.54 ms`** | **-14% p95 / -5% p99** |
| `bench` warm `dependents` (`p95` / `p99`) | `19.72 ms` / `29.41 ms` | **`17.31 ms` / `19.85 ms`** | **-12% p95 / -33% p99** |
| `bench` peak RSS | `267,312 KiB` | **`178,224 KiB`** | **-89 MiB (-33%)** |
| `bench:workload` (`pointer` cold / p50 / p95) | `~1,000+ ms` / `~17–20 ms` / `~31–45 ms` | **`60.95 ms` / `13.15 ms` / `16.30 ms`** | **>16× cold / 2× faster p95** |
| `bench:scale` (10,000 files) | `9,280 ms` / `129 MiB` | **`8,576 ms` / `107 MiB`** | **-8% time / -22 MiB** |
| `bench/installed.ts` (6 tests) | `2.25 s` | **`0.42 s`** | **5.3× faster** |
| `dist/index.js` bundle size | `157.53 KB` | **`96.28 KB`** | **-39%** |
| Runtime `dependencies` | `@opencode/plugin`, `typescript` | **`@opencode/plugin` only** | **`typescript` removed** |

![Median and 95th-percentile warm latency and maximum response size for trace, callers, and dependents queries.](bench/results.svg)

### Competitive Comparison (`bun run bench:compare`)

![Call-site precision, recall, and F1 comparison across Carto, TypeScript compiler API, regex call search, and ripgrep.](bench/compare-accuracy.svg)

![Context payload size in UTF-8 bytes comparing Carto, ripgrep, grep-plus-read, and full src dump.](bench/compare-context.svg)

![Median and 95th-percentile query latency comparing Carto, ripgrep CLI, and TypeScript compiler API.](bench/compare-latency.svg)

- **Accuracy:** 210 labeled TypeScript call-site examples (`bun run bench:accuracy`) — **precision 1.00, recall 1.00** (covering aliases, barrels, namespaces, typed arrows, shadowing, callbacks, constructs, and lookalikes).
- **Context size:** Returns 135–198 bytes of resolved evidence instead of multi-kilobyte grep dumps and full-file reads (>99.8% payload reduction vs reading `src/`).

---

## Upgrading & Rollback

### Upgrading to `5.0.0` (from `4.0.0` or `3.2.7`)

1. Update the package: `bun add opencode-carto@5.0.0` (or `npm install opencode-carto@5.0.0`).
2. Keep a single `opencode-carto` entry in `opencode.json`, reload OpenCode (`/reload`), and start a fresh session (do not reuse cursors from earlier versions).
3. `typescript` is no longer required as a runtime dependency. No manual cache deletion is needed — `CARTO_PERSIST_INDEX=1` automatically invalidates incompatible fact schemas.
4. **If upgrading from `3.2.7`:** Remember that `4.0.0+` interprets natural-language questions automatically when `intent` is omitted (use `intent: "understand"` for literal keyword queries) and uses `64` default steps for unconfigured graph queries (`preset: "normal"` restores 24 steps).

### Testing a Local Source Checkout

Build with `bun install --frozen-lockfile && bun run build` (requires Rust stable toolchain), then point `opencode.json` at the absolute path to the package directory containing `package.json`:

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

Restore your previous `opencode.json`, pin `opencode-carto@4.0.0` (or `opencode-carto@3.2.7`), reload OpenCode, and start a new session. No repository cache conversion is required.

---

## Compatibility

| `opencode-carto` | `@opencode/plugin` | Runtime & Platforms |
| --- | --- | --- |
| `5.4.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native Rust binaries for all 8 targets: `win32-x64`, `win32-arm64`, `linux-x64-gnu`, `linux-arm64-gnu`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`; definition miss suggestions, ranking & pagination improvements) |
| `5.3.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native Rust binaries: Windows x64, Linux x64/arm64, macOS arm64/x64; agent adoption hooks, bundled `carto-navigation` skill, bare-call inline peek, expanded NL question parsing) |
| `5.2.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native Rust binaries: Windows x64, Linux x64/arm64, macOS arm64/x64; Git security hardening, expanded AST/semantic accuracy, 512-step graph traversal) |
| `5.1.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native Rust binaries: Windows x64, Linux x64; adds Roblox Luau `.luau` and Godot GDScript `.gd`) |
| `5.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native Rust binaries: Windows x64, Linux x64; build from source via `bun run build:native` on other targets) |
| `4.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (pure JS + `typescript@6.0.3`) |
| `3.2.x` | `2.6.2` | Node 20+ / Bun 1.4.5 |
| `3.1.x` | `2.6.2` | Node 20+ / Bun 1.4.5 |
| `3.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |
| `2.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |
| `1.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |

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

- **Missing native addon error (`Missing native Rust addon for <platform>/<arch>`):** Prebuilt binaries cover all 8 platforms: `win32-x64`, `win32-arm64`, `linux-x64-gnu`, `linux-arm64-gnu`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-arm64`, and `darwin-x64`. On other targets (such as FreeBSD or 32-bit architectures), build from source with Rust stable via `bun run build:native` or pin `opencode-carto@4.0.0` for the pure-JS fallback.
- **Tool not visible in OpenCode:** Confirm `opencode-carto` appears once in `opencode.json`'s `plugins` array and run `/reload`.
- **`Carto tool name already in use`:** Another plugin or duplicate local checkout already registered `carto`. Keep only one entry.
- **Empty results:** Try `intent: "definitions"` for JS/TS without `scope`, or `intent: "usages"` / `references` when searching for callbacks or constructors (`new Foo()`).
- **`STOP stale_cursor` or `STOP invalid_cursor`:** Files changed or the cursor was already consumed/expired. Restart the same query without `cursor`.

---

## Development & Building from Source

Requires **Rust stable** (`cargo` / `rustc`), **Bun 1.4.5+**, and **Node 20+**.

```bash
bun install --frozen-lockfile
bun run build:native      # compiles crates/carto-napi -> native/carto.<platform>.node
bun run build             # builds native addon + dist/index.js + dist/*.d.ts
bun run test:rust         # runs cargo test --workspace (22 unit tests)
bun run release:check     # test:rust + lint + format:check + typecheck + build + bun test + bench:accuracy
bun run release:verify    # release:check + packs & installs tarball + runs installed tests
node bench/smoke.mjs      # packs, installs, and verifies Node.js N-API loading
bun run bench             # local warm/cold latency + RSS benchmark
bun run bench:workload    # default vs pointer caller workload benchmark
bun run bench:scale       # 10,000-file traversal + 100,000-module synthetic path benchmark
bun run bench:reliability 1  # seeded stress check across disabled/memory/host/persistent modes
```

Further documentation:
- [docs/architecture.md](docs/architecture.md) — Rust workspace, N-API bridge, `GraphStore`, and OpenCode host boundary.
- [docs/quality.md](docs/quality.md) — Test suites, accuracy scoring, reliability seeds, and quality gates.
- [docs/workload.md](docs/workload.md) — Benchmarking methodology and paired cross-version comparisons.
- [CHANGELOG.md](CHANGELOG.md) — Full release history.

---

## License

MIT — see [LICENSE](LICENSE).
