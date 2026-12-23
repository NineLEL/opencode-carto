# opencode-carto

Read-only repository navigation for OpenCode. The `carto` tool and subagent locate entry points, symbols, resolved imports, calls, error origins, routes, and configs. JavaScript and TypeScript use a native Rust (`oxc`) parser and semantic engine; other languages use lightweight Rust scanners.

## Upgrading to 4.0.0 from 3.2.7

`opencode-carto@4.0.0` introduces natural-language question interpretation, expanded default graph traversal, and configurable model guidance. Upgrade `opencode-carto` in your project, keep only one Carto entry in `opencode.json`, reload OpenCode, and start a new session without reusing old cursors. To test a local checkout instead of the npm package, build with `bun install --frozen-lockfile` and `bun run build`, then point your OpenCode V2 plugin entry at the absolute path to the **package directory** containing `package.json`.

With no explicit intent, the following question forms select a search automatically:

| Query | Search |
| --- | --- |
| Who calls save? | `callers` |
| How does run reach save? | `path` (also accepts `Path from run to save`) |
| Show the call tree for run | `call-tree` |
| Trace callers of save | `trace` |
| Which tests call save? | `tests` |
| What implements Storage? | `implementations` (JS/TS) |
| Show references to save | `references` (includes callbacks) |
| Show the hierarchy of Base | `hierarchy` (JS/TS inheritance) |
| What is affected by my changes? | `changed-impact` (requires Git) |
| How does value flow through run? | `flow` (JS/TS, heuristic) |
| Import path from src/entry.ts to src/api.ts | `module-path` (file imports) |
| What does save call? | `callees` |
| Where is save defined? | `definitions` (JS/TS) |
| Where is save used? | `usages` (JS/TS) |
| What breaks if I rename save? | `impact` |
| How does session caching work? | `concept` |
| Show the repository layout | `understand` at zoom 0 |
| Show entry points | `architecture` |
| Show routes | `routes` |
| List config files | `config` |
| Show the module graph | `modules` |
| Draw a dependency diagram | `diagram` |
| Show module boundaries | `boundaries` |
| Show module health | `health` |
| Find dependency cycles | `cycles` |
| Find unused functions | `unused` |
| Show unused exports | `unused-exports` |
| What does src/main.ts import? | `dependencies` |
| Who imports src/api.ts? | `dependents` |
| Show exports of src/api.ts | `exports` (also `List public exports` for the whole scope) |
| Find files related to src/api.ts | `related` |
| Where can I extend register? | `extend` |
| Where should I debug validate? | `debug` |
| Find tests for save | `test` (keyword search) |
| Where is RangeError thrown? | `error` |
| Which files changed? | `changes` (Git) |
| Show history of save in src/api.ts | `history` (Git) |

These are supported question patterns. Unrecognized wording stays a keyword search. Use repository-relative file paths without spaces in questions. Import, export and history questions about one file narrow `scope` to that file, including when you supply its parent folder. Reverse imports and related files set `targetFile` so consumers stay visible. Conflicting explicit paths disable that inference. A question like “What calls this function?” needs a symbol name. To ask about an identifier named `it`, put it in backticks. Where space permits, `HINT` (JSON `hint`) suggests a next step for empty, incomplete or ambiguous answers, including how to select a path endpoint.

Try `{"query":"Who calls loadCartoConfig?","scope":"src"}` in this repository. Look for `map` in `src/map.ts`. Repeat the same question with the latest cursor for more results. For a literal keyword search use `intent: "understand"`. Explicit intents, strict searches and exact matching disable question interpretation.

For JavaScript and TypeScript, `callers` finds ordinary invocations such as `Factory()`. Use `usages` to distinguish `new Factory()` (`constructs`) from an ordinary call (`calls`). `references` and graph traversals retain construction edges and may display them as calls. When `CARTO_PERSIST_INDEX=1` is enabled, the first search after upgrading rebuilds older host syntax facts as needed, even for unchanged files. No manual cache deletion is required.

The optional plugin setting `guidance` controls the tool description and a short navigation recommendation in outgoing model requests where `carto` is available. The default `balanced` recommends Carto for code navigation. `preferred` suggests starting repository exploration with Carto. `passive` keeps the tool and subagent available without adding a recommendation to the request. User and project instructions take precedence. These settings leave permissions, other tools, chat history and project files alone. Example entry for a local build:

```json
{"plugins":[{"package":"/absolute/path/to/opencode-carto","options":{"guidance":"preferred"}}]}
```

Optional project guidance for `AGENTS.md`: ask the project owner before appending this example. Preserve all existing instructions. Carto never edits this file.

> For unfamiliar code, ask Carto a navigation question. Use `definitions` to locate a symbol, `callers` before changing a signature, and `path` with `to` to trace a call. Delegate multi-file investigations to the Carto subagent for coordinates, confidence and gaps. Follow `NEXT` with the original query and latest cursor. Verify `H` matches in source. Respect user and project instructions.

To roll back, restore your original plugin configuration, pin `opencode-carto@3.2.7`, reload and start a new session. No repository cache conversion is required. Repeat the example with `{"query":"loadCartoConfig","intent":"callers","scope":"src"}`.

Symbol relationship questions use case-sensitive exact matching by default. Ask `Who calls save?` to exclude `saveAs` and `saveAll`. Supply `match: "prefix"` for a wider search. Once a page returns a cursor, repeat the original query and cursor; Carto remembers the search settings, including explicit match modes. Discovery questions such as `Find tests for save` rank keywords.

### Follow a call across files

For **file dependencies**, use `Import path from src/entry.ts to src/api.ts` with repository-relative filenames. Include intermediate files in scope. The shorthand accepts paths without spaces. Use `intent: "module-path"` with `targetFile` and `toFile` for names containing spaces.

For **value flow**, ask `How does value flow through run?` with a local variable or parameter and the function that owns it. Check the reported steps in source. For **change review**, ask `What is affected by my changes?` in a Git checkout. Add `changedOnly: true` to limit starting functions to those intersecting changed lines.

Ask `How does run reach save?` for the shortest resolved call path. Use the exact symbol names, including capitalization. For example, if several files define `save`, select both endpoints while keeping the intermediate files in scope:

```json
{
  "query": "How does run reach save?",
  "targetFile": "src/entry.ts",
  "toFile": "src/store.ts",
  "scope": "src",
  "depth": 5
}
```

The default depth is three calls. Increase it up to eight for longer paths. If you want to explore without choosing a destination, try `Show the call tree for run` for downstream calls or `Trace callers of save` for upstream calls. Include the test directory in scope when asking `Which tests call save?`.

## Install

```bash
bun add opencode-carto
# or
npm install opencode-carto
```

For OpenCode V2, add `opencode-carto` to the `plugins` list in your project's `opencode.json`. Keep any other plugins you already use. A minimal file looks like this:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-carto"]
}
```

## Try it in OpenCode

Ask **“Use carto to find who calls `loadCartoConfig` in `src`.”** Replace the name and folder with ones from your project. If you are exploring an unfamiliar project, start with **“Use carto to show me this project's entry points.”**

For example, in Carto's own repository the first request can use these tool arguments:

```json
{
  "query": "loadCartoConfig",
  "intent": "callers",
  "scope": "src",
  "targetFile": "src/config.ts",
  "match": "exact"
}
```

This finds the call inside `map` in `src/map.ts`. **`scope` controls where to search**; keep the callers in that folder. **`targetFile` picks the definition** when several files use the same name. Both paths start at the repository root.

### Searching folders with Unicode names

Use the exact spelling from your repository. For example, to find callers of `target` in `🌱資料`, use `{"query":"target","intent":"callers","scope":"🌱資料","targetFile":"🌱資料/例🌱.ts"}`. Carto accepts combining marks after the first character, so names such as `नमस्ते.ts` work too. Some emoji sequences contain invisible joiners and are still excluded.

### Searching Python, Go and Rust

- **Python:** If `main.py` uses `import first as a, second as b` and calls `b.save()`, ask for callers of `save` with `targetFile: "second.py"`. Keep both files in scope. Carto also reads single-line groups such as `from api import (read, save as write)`.
- **Go:** Search for the method name `Save` in `func (s *Store) Save()`. Narrow `scope` to the package when several types have a method with that name.
- **Rust:** Search for `size` in `pub const fn size()`. Carto recognizes common function qualifiers, including `unsafe` and `extern "C"`.

These languages use lightweight scanners. Multiline imports, generated code, macros and runtime method selection can leave gaps. Check the source before acting on a heuristic (`H`) result.

### Finding inherited methods

Ask “Use Carto to show what `Child.go` calls.” Keep the subclass and its base class in scope. If `Child` overrides `run`, `this.run()` can point to `Child.run` while `super.run()` points to the parent implementation. For simple JS/TS classes, Carto follows direct imports and named `extends` chains. Check `H` results against the source: runtime subclasses and mixins can change which method runs.

### Following calls through index files

If `main.ts` imports `target` through several `index.ts` files, search for `target` and keep all those files in `scope`. Use `targetFile` to select the file that defines the function. Carto follows re-exports through cycles and counts a call once when several routes lead to the same definition.

If two `export *` statements expose different functions called `target`, Carto cannot confirm which one is called. An explicit `export { target } from './api'` selects the definition. Use `intent: "usages"` to inspect references when a caller is missing.

### Running searches in parallel

You can run independent searches together. For one paginated search, request one page at a time. If two requests use the same cursor, only one can advance. Continue with the cursor from the successful response. If you cancel a search and lose the next cursor, restart with the original query and leave out `cursor`.

### How to read the answer

- `D` means Carto observed a declaration or other fact directly. `R` means it resolved a relationship. `H` marks a possible match that needs checking.
- `NEXT cursor=…` means there is more to check. Ask the agent to continue with the same query and the latest cursor. For JSON, use the `cursor` field. If a row is too large, increase `bytes` up to 2048.
- `STOP stale_cursor` means the saved view changed. Start the search again without the cursor. Do the same for `invalid_cursor` if the query changed or the cursor expired.
- `STOP complete` means Carto finished the selected search. Dynamic calls and files outside the scope can still be missing. If an expected caller is absent, widen `scope` and try `usages` for JS/TS references such as callbacks.

For shorter answers use `format: "pointer"`. To see the route through several callers, use `intent: "trace"`. See the [tool options](#tool-carto) and [intent guide](#intents) for more examples.

## Troubleshooting

If the tool is missing, check that your OpenCode V2 configuration contains `opencode-carto` once in `plugins`. Use `/reload` after saving. If OpenCode reports `Carto tool name already in use`, check for another plugin registering `carto` or a second local copy. Keep one registration. This release builds against `@opencode/plugin` 2.6.2.

If a result is empty, try `intent: "definitions"` for JS/TS and remove `scope` temporarily. For a long answer, use `format: "pointer"` and follow the latest cursor until completion.

## Benchmark

Run `bun run bench:workload` in the source checkout to compare full caller searches in default and pointer formats. To use another repository, run `bun bench/workload.ts ../my-app src loadSettings` with a known function and its callers in scope. The script reads the selected folder directly. It reports first and repeated search times, peak memory and total UTF-8 bytes across pages.

Maintainers: `bun run release:verify` runs the release checks, packs the build, installs it in a temporary project and repeats the plugin tests against the installed entry point. Installation may require registry access. The tests use a simulated OpenCode host. `bun run test:host` additionally checks registration in a standalone OpenCode V2 CLI. See the [release criteria](docs/v4-acceptance.md) for paired performance, held-out accuracy and seeded reliability runs.

![Median and 95th-percentile warm latency and maximum response size for trace, callers, and dependents queries.](bench/results.svg)

The chart uses Carto’s own `src/` directory on Windows x64 with Bun 1.4.5. `trace` and `dependents` look up `loadCartoConfig`; `callers` looks up `map` with exact matching. Each run checks expected relationships, visited file count and `STOP complete`. The benchmark measures warm latency on a small project. It does not measure precision, recall or performance across large monorepos.

The [benchmark](bench/map.bench.ts) calls `map()` directly with the `full` preset and statistics enabled. It reports the first run separately, then rotates the query order across 100 rounds. The bars show median and 95th-percentile latency; response sizes include footers. Measurements exclude OpenCode and model overhead and will vary with hardware and repository size.

Run `bun run bench` to print the measurements or `bun run bench --plot` to regenerate the SVG.

`bun run bench:accuracy` checks 210 labeled TypeScript examples: ten hand-written cases and 200 combinations of import styles, call syntax and lexical contexts. The comparison charts below use the original ten cases. `bun run bench` also prints warm p99 latency and peak RSS for the whole process. `bun run bench:scale` creates and removes 10,000 small Python files, traverses them through cursors, and separately checks a path in a synthetic 100,000-module graph. The scale script reports process RSS at each measurement.

### Competitive comparison

![Call-site precision, recall, and F1 comparison across Carto, TypeScript compiler API, regex call search, and ripgrep.](bench/compare-accuracy.svg)

![Context payload size in UTF-8 bytes comparing Carto, ripgrep, grep-plus-read, and full src dump.](bench/compare-context.svg)

![Median and 95th-percentile query latency comparing Carto, ripgrep CLI, and TypeScript compiler API.](bench/compare-latency.svg)

The [comparison benchmark](bench/compare.ts) runs three reproducible suites on Windows x64 with Bun 1.4.5:

- **Accuracy**: Scores the ten labeled TypeScript call-site fixtures from `bench/accuracy.ts` (direct calls, aliases, barrel re-exports, namespace imports, typed arrows, shadowing, callbacks, strings, and lookalike methods). The regex and `rg -w` baselines exclude `import` and `function` declaration lines and are scored per fixture.
- **Context payload**: Measures UTF-8 bytes returned on `src/` (17 TypeScript files, 208.2 KB) for single-query Carto output versus raw `rg -n`, reading matched files after grep (or the three-file chain for `trace`), and dumping all of `src/`. For unique identifiers like `loadCartoConfig`, raw `rg` output is nearly as small as Carto's, though it lacks semantic classification and multi-hop resolution.
- **Latency**: Compares warm in-process Carto graph queries (`callers`, `trace`), `rg -n` CLI subprocess invocations (which include process spawn overhead and perform lexical search only), Carto's isolated no-lib TypeScript compiler pass (`usages`), and cold `ts.createProgram` with default libs (without an incremental language server).

Run `bun run bench:compare` to print the JSON results or `bun run bench:compare --plot` to regenerate the three comparison SVGs. If `rg` is not on `PATH`, the script falls back to an in-process regex scanner labeled `Text search (regex)`.

## Tool: `carto`

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` (1–200 chars) | *required* | Navigation question, concise keywords, identifier or stack trace fragment. |
| `targetFile` | `string` | none | Graph definition file used to disambiguate same-named symbols while callers remain in the traversal scope. |
| `to` | `string` | none | Exact destination symbol for `path`, or file for `module-path`. |
| `toFile` | `string` | none | Limit the destination of `path` to one file or specify a `module-path` destination. |
| `expression` | `string` | none | For `flow`, choose a local identifier or parameter inside the function named by `query`. |
| `changedOnly` | `boolean` | `false` | Restrict `changed-impact` function roots by Git diff hunks. File and importer context remains visible. |
| `strict` | `boolean` | `false` | Require all effective query terms in a matched field. |
| `explain` | `boolean` | `false` | Include ranking scores, coverage counts, and, for JSON, timing and permission checks when space allows. |
| `scope` | `string` | repo root | Relative directory or single file (`/` or `\` normalized; traversal blocked). |
| `intent` | see below | inferred, then `"understand"` | Choose explicitly to disable question interpretation. |
| `depth` | `integer` (1–8) | `3` | Maximum call hops. `callers` and `callees` default to one hop. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout/manifests, `1` declarations, `2` declarations + imports + call hints. |
| `preset` | `"tiny" \| "quick" \| "normal" \| "deep" \| "full" \| "auto"` | `"normal"` | Budget preset controlling default `steps`, `bytes`, and row cap (`"auto"` enables adaptive sizing). |
| `steps` | `integer` (1–64) | 64 for graph searches, otherwise preset | Traversal candidates per page. An explicit preset in the query or `.carto.json` sets the default for all searches. Explicit `steps` wins. Directory enumeration, permissions, cache validation, Git, LSP and resolution are additional work. |
| `bytes` | `integer` (128–2048) | preset | Max UTF-8 response size including footers (hard ceiling when `adaptive` / `"auto"`). |
| `ext` | `string[]` (max 12) | all supported | File extensions to include (e.g. `["ts", "go"]`). |
| `match` | `"auto" \| "exact" \| "prefix" \| "fuzzy"` | `"auto"` | Identifier matching strategy. |
| `kind` | `string[]` (max 12) | all | Symbol kinds (`function`, `class`, `method`, `interface`, `type`, `struct`, etc.). |
| `exported` | `boolean` | `false` | Return only exported/public declarations. |
| `include` | `string[]` (max 12) | all | Glob patterns to include. |
| `exclude` | `string[]` (max 12) | none | Glob patterns to exclude. |
| `signatures` | `boolean` | `false` | Append compact symbol signatures. |
| `cursor` | `string` | none | Resume token from `NEXT cursor=...` without duplicate rows. |
| `offset` | `integer` (>= 0) | `0` | Byte offset for large-file navigation. |
| `sample` | `"head" \| "tail"` | automatic | Explicit samples and positive offsets use 32 KiB. Graph queries and `deep`/`full` use up to 1 MiB. Other searches start with 32 KiB or 128 KiB at zoom 2 and for import relationships. |
| `compact` | `boolean` | `false` | Factor out shared directory prefix (`@ dir/`). |
| `stats` | `boolean` | `false` | Append `STATS dirs=.. files=.. hits=..`. |
| `shards` | `integer` (1–8) | `1` | Partition candidate scope into disjoint `NEXT cursor=...` shard briefs. |
| `format` | `"default" \| "pointer" \| "json"` | `"default"` | `pointer` emits compact coordinates; `json` returns structured hits and pagination. Peeks are available in default text mode. |
| `peek` | `integer` (0–5) | `0` | Attach a tiny 1–5 line snippet window around top hits (ignored in `"pointer"` mode). |
| `since` | `string` | none | Prior `STAMP <id>` token to detect changed files and emit `STALE <path>`. |
| `checkStale` | `boolean` | `false` | Verify cached stamps and content hashes against disk before serving. |
| `adaptive` | `boolean` | `false` | Start with conservative effective `steps`/`bytes` and expand within ceilings on ambiguity. |
| `cochange` | `boolean` | `false` | Boost files co-changed in recent `git log` history (auto-used in `related`/`impact`). |

Graph searches such as `callers`, `path`, `definitions` and `usages` need to visit the scope before returning relationships. With no budget settings they can visit up to 64 candidates while retaining the normal 768-byte response budget. Set `preset: "normal"` for the previous 24-step limit. When the source folder is known, use `scope` to keep the search focused and include all relevant callers.

### Intents

| Intent | Purpose |
| --- | --- |
| `understand` | Entry points, structure, and key symbols. |
| `concept` | Rank declarations using identifiers, nearby documentation and a small built-in synonym list. No embeddings or network calls. |
| `definitions` / `usages` | JS/TS compiler declarations and references, including imports, types, reads, writes, constructors and calls. |
| `hierarchy` / `implementations` | JS/TS explicit inheritance and interface relationships in both directions or toward descendants. |
| `flow` | Heuristic JS/TS value propagation through direct assignment, return and argument-to-parameter relationships. |
| `path` / `call-tree` | A shortest resolved call chain to `to`, or downstream edges grouped by hop. |
| `module-path` | Shortest import chain between exact repository-relative filenames. |
| `modules` / `diagram` | Resolved local import edges. `diagram` JSON details are Graphviz DOT statements; wrap them in `digraph { ... }`. |
| `boundaries` | Imports between top-level directories or first-level children of `src`, `lib`, `packages`, and `apps`. |
| `health` | Per-file import, consumer, unresolved specifier, callable, and call counts. |
| `unused-exports` | Exported function candidates with no observed import in scope. Public APIs and dynamic references need review. |
| `history` | Use a single file as `scope`. List up to 32 Git commits where the literal query's occurrence count changed. |
| `extend` | Plugin, factory, interface, and adapter registration points. |
| `debug` | Guards, validation, checks, and git-modified files. |
| `test` | Prioritize test suites, specs, mocks and fixtures while retaining matching source context. Use `tests` for test callers. |
| `dependencies` | Local modules and packages imported by a file/scope. |
| `dependents` | Find imports and re-exports of a file or symbol. Zoom 2 also reports heuristic calls by name, which can include unrelated functions with the same name. |
| `related` | Companion files (tests, specs, types, stories) and direct imports. |
| `exports` | Public declarations and barrel re-exports. |
| `impact` | Potentially affected consumers, call sites, and tests. |
| `error` | Error/exception origins and parsed stack trace frames. |
| `changes` | Currently modified/staged working-tree files (graceful git fallback). |
| `architecture` | Workspaces, manifests, entry points and OpenCode/NestJS hooks. Zoom 0 returns the broader file layout. |
| `routes` | Static Express/Fastify/Hono-style registrations, Next.js App Router files, FastAPI/Flask and Django routes, and React hook candidates. |
| `config` | Match recognized project config, env, build and workspace filenames without opening their contents. Ignore rules and Carto settings still apply. |
| `callers` / `callees` | Incoming / outgoing calls with enclosing function names and call-site coordinates. |
| `references` | Callback, value, and non-call symbol references. |
| `trace` | Follow incoming calls breadth-first. Hop 1 calls the query symbol; hop 2 calls a hop-1 function. |
| `tests` | Find direct and indirect callers in test files. This is static mapping, not runtime coverage. |
| `changed-impact` | Start from files in Git status, include importers, and follow callers of functions in changed files. Use `*` for all changes. |
| `cycles` | Find cycles among resolved local module imports. Use `*` or a path keyword. |
| `unused` | Flag potentially unused non-exported functions. Use `*` to scan the scope. Verify before deleting. |

### Graph queries

Use `query: "*"` to enumerate a specialized intent, for example `{"intent":"routes","query":"*","scope":"src"}`. `routes`, `config`, and `error` omit generic declarations, imports and entry-point suggestions at all zoom levels. `no_matches` means Carto found no supported matches in the scanned scope. Dynamic routes and custom framework wrappers can require source review.

Use `{"query":"validate","targetFile":"src/auth.ts","intent":"callers","match":"exact"}` to keep callers across the project while selecting one definition file. `references` includes calls and selected JS/TS value uses such as callbacks. Use `*` with `exports` to list public declarations. Exact identifier matching is case sensitive.

`complete` means the selected traversal and page finished. Static analysis can miss indirect calls, runtime dispatch, unsupported files and generated code. Directories resume in batches of 2,048 entries. Limits are 400,000 queued candidates, 500,000 counted cursor facts and 16 MiB of JS/TS windows per semantic query. Capacity errors return `partial` and a narrowing hint. Read `coverage` in JSON with `stats:true` when space permits. Unresolved imports include external packages. A clipped shard brief has a separate continuation cursor for more shard IDs. Restart on `stale_cursor`, `invalid_cursor` or `invalid_stamp`. Use `checkStale` for same-size, same-timestamp edits inside scanned windows.

```json
{"intent":"path","query":"execute","to":"loadCartoConfig","scope":"src","depth":5}
```

```json
{"intent":"flow","query":"main","expression":"input","depth":5,"format":"json","explain":true,"preset":"full"}
```

Compiler queries build a program from the authorized JS/TS files in scope without loading ambient libraries or external packages. Flow results are path-insensitive and can combine independent calls. `changedOnly` compares tracked files against HEAD and uses file-level fallback for untracked files, unavailable diffs, and declarations without end positions. It checks up to 128 changed files. Component script blocks in Vue and Svelte use TypeScript syntax scanning for ordinary navigation. Dart, Scala, Elixir, and Lua support is limited to lightweight patterns.

```json
{"query":"loadCartoConfig","scope":"src","intent":"trace","depth":3,"match":"exact","format":"json","bytes":1024}
```

Each JSON page has `stop` and `hits`. A graph edge includes `file`, `line`, `col`, `kind`, `symbol` (caller), `target` (`path:name`), `hop`, `conf`, and `detail`. Optional fields include `cursor`, `stats`, `stamp`, and `stale`. Shard briefs have `cursors` and `shards`. If a row cannot fit, increase `bytes` on the next page. Use `match: "exact"` for case-sensitive graph symbol names.

Resume with the same `query` and the returned `cursor`. Cursors are single-use, session-local and bound to the repository. When traversal spans pages, graph edges are produced after the scope has been visited. Keep both definitions and consumers in scope; shard results only connect files within that shard. If the first read clips a file, the continuation widens the scan of that file to 1 MiB. Explicit tail/offset reads count newlines in up to 16 MiB of preceding content to preserve line numbers. Larger prefixes and incomplete samples report partial coverage.

The session index reuses declarations, calls and imports by canonical path and content hash. `stats` includes a `reused` count for graph queries. `cache.enabled: false` disables reuse. JS/TS resolution follows named, default and namespace imports, aliases, barrel files, nested TypeScript path maps, and simple `package.json` workspaces (literal directories and `dir/*`, with entry points and subpath exports). Python supports local modules and aliases. Other languages rely more heavily on name matching. Dynamic dispatch, shadowing, generated code, multiline syntax and indirect references can yield missing or ambiguous edges. File-level Git impact can include unchanged functions in an edited file.

### Confidence markers & footers

- `D` — Directly observed directory, file, manifest, workspace, config, or changed file.
- `R` — Resolved static binding, import, re-export, companion-file relationship or LSP-confirmed hit. Static binding resolution does not guarantee execution at runtime.
- `H` — Heuristic match (declaration, signature, call hint, unresolved import, framework hit, stack frame, error origin, or a truncation notice such as `truncated >128KB`).

Text responses include:

```text
STOP <complete|partial|steps|output|no_matches|invalid_scope|invalid_cursor|stale_cursor|invalid_stamp|missing_destination|file_required> [<used>/<steps>][ clipped]
```

Optional footers (included only when within `bytes`):

- `STALE <path>` (when `since` or `checkStale` detects modified files)
- `STATS dirs=<d> files=<f> hits=<h>` (when `stats: true`)
- `NEXT cursor=c_<id>[ shard=<i>/<n>][ scope=<scope>]` (when more results remain or `shards > 1`)
- `STAMP s_<hash>` (deterministic stamp token for subsequent `since` checks)

## Configuration

Optional `.carto.json` at the repo root (read-only, symlink-guarded; cannot weaken safety limits):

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

`.cartoignore` is supported alongside `.gitignore` (root and nested directories).

## Safety guarantees

- Read-only operation with `@opencode/plugin` and the native Rust (`oxc`) N-API engine (zero `typescript` runtime dependency).
- The plugin requests `glob` for traversal and metadata and `read` for source contents. Git status/history run locally in the project; optional LSP probes depend on host capabilities.
- Path traversal and symlink protection via `lstat` + `realpath` (including optional `.carto-cache.json`).
- UTF-8 response budgets and traversal steps are bounded separately. Cancellation is cooperative; synchronous parsing can delay it.
- OpenCode calls use memory by default. To reuse graph facts between sessions, set `CARTO_PERSIST_INDEX=1` in the OpenCode server environment. This stores identifiers, file paths, import specifiers, call coordinates and hashes in plugin storage outside the repository. Treat this metadata as private. The index has at most 512 slots of 64 KiB each. Source reads still require permission, content is checked before reuse, and import targets are resolved anew. Disable reuse with `cache.enabled: false`; disabling does not erase previously stored slots. Repository configuration alone cannot enable hosted persistence. The internal standalone test API retains separate opt-in metadata persistence.
- Graceful fail-open fallbacks when LSP capabilities or `git` history are unavailable.

## Compatibility

| `opencode-carto` | `@opencode/plugin` | Node / Bun |
| --- | --- | --- |
| `5.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 (prebuilt native binaries: Win x64, Linux x64, macOS arm64/x64) |
| `4.0.0` | `2.6.2` | Node 20+ / Bun 1.4.5 |
| `3.2.x` | `2.6.2` | Node 20+ / Bun 1.4.5 |
| `3.1.x` | `2.6.2` | Node 20+ / Bun 1.4.5 |
| `3.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |
| `2.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |
| `1.0.x` | `2.6.x` | Node 20+ / Bun 1.4+ |

## Upgrading

See [CHANGELOG.md](./CHANGELOG.md) for the full release history.

- `0.3.0 → 0.4.0`: Added `match`, `kind`, `exported`, `include`, `exclude`, `signatures`, multiline parsing, comment/string stripping. Defaults remain backward-compatible.
- `0.4.0 → 0.5.0`: Added `preset`, `cursor`, `offset`, `sample`, `compact`, `stats`, and `NEXT` continuation lines.
- `0.5.0 → 0.6.0`: Resolved relative/alias imports emit `R` instead of `H`; added `dependencies`, `dependents`, `related`, `exports`.
- `0.6.0 → 0.7.0`: Added `impact`, `error`, `changes`, stack trace parsing, and git-aware ranking.
- `0.7.0 → 0.8.0`: Added `architecture`, `routes`, `config`, framework detectors, and Java/Kotlin/C#/PHP/Ruby/C/C++/Swift imports.
- `0.8.0 → 0.9.0`: Added `.carto.json`, `.cartoignore`, bounded LRU file cache, and `bench/map.bench.ts`.
- `0.9.0 → 1.0.0`: Stabilized public schema, output contract, cross-platform CI matrix (Linux/Windows/macOS), and docs.
- `1.0.0 → 2.0.0`: Added backward-compatible `shards`, `format: "pointer"`, `peek`, negative-space ledger, `since`/`checkStale` hash-stamped stale guards, `adaptive`/`preset: "auto"` budget sizing, opportunistic LSP `H → R` promotion, `cochange` ranking via `git log`, and opt-in persistent metadata cache (`cache.persistent: true`).

## Development

```bash
bun run release:check   # typecheck + build + bun test
bun run bench
bun run bench:compare
bun run bench:accuracy
bun run bench:scale
bun bench/host.ts       # after build, requires the OpenCode CLI
node bench/smoke.mjs    # packs, installs and runs queries in a temporary directory
```

## License

MIT
