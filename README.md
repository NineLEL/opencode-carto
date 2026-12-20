# opencode-carto

Read-only repository navigation for OpenCode. The `carto` tool and subagent locate entry points, symbols, resolved imports, calls, error origins, routes, and configs. JavaScript and TypeScript use the TypeScript compiler for syntax and local bindings; other languages use lightweight scanners.

## Install

```bash
bun add opencode-carto
# or
npm install opencode-carto
```

Register `opencode-carto` in your OpenCode plugin configuration.

## Benchmark

![Median and 95th-percentile warm latency and maximum response size for trace, callers, and dependents queries.](bench/results.svg)

The chart uses Carto’s own `src/` directory on Windows x64 with Bun 1.4.5. `trace` and `dependents` look up `loadCartoConfig`; `callers` looks up `map` with exact matching. Each run checks expected relationships, visited file count and `STOP complete`. The benchmark measures warm latency on a small project. It does not measure precision, recall or performance across large monorepos.

The [benchmark](bench/map.bench.ts) calls `map()` directly with the `full` preset and statistics enabled. It reports the first run separately, then rotates the query order across 100 rounds. The bars show median and 95th-percentile latency; response sizes include footers. Measurements exclude OpenCode and model overhead and will vary with hardware and repository size.

Run `bun run bench` to print the measurements or `bun run bench --plot` to regenerate the SVG.

## Tool: `carto`

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` (1–200 chars) | *required* | Concise keywords, identifiers, or stack trace fragment. |
| `targetFile` | `string` | none | Graph definition file used to disambiguate same-named symbols while callers remain in the traversal scope. |
| `scope` | `string` | repo root | Relative directory or single file (`/` or `\` normalized; traversal blocked). |
| `intent` | see below | `"understand"` | Biases ranking and extraction toward the task goal. |
| `depth` | `integer` (1–8) | `3` | Maximum call hops. `callers` and `callees` default to one hop. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout/manifests, `1` declarations, `2` declarations + imports + call hints. |
| `preset` | `"tiny" \| "quick" \| "normal" \| "deep" \| "full" \| "auto"` | `"normal"` | Budget preset controlling default `steps`, `bytes`, and row cap (`"auto"` enables adaptive sizing). |
| `steps` | `integer` (1–64) | preset | Traversal candidates processed per page. Directory enumeration, permissions, cache validation, Git, LSP and resolution are additional work. |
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

### Intents

| Intent | Purpose |
| --- | --- |
| `understand` | Entry points, structure, and key symbols. |
| `extend` | Plugin, factory, interface, and adapter registration points. |
| `debug` | Guards, validation, checks, and git-modified files. |
| `test` | Test suites, specs, mocks, and fixtures. |
| `dependencies` | Local modules and packages imported by a file/scope. |
| `dependents` | Find imports and re-exports of a file or symbol. Zoom 2 also reports heuristic calls by name, which can include unrelated functions with the same name. |
| `related` | Companion files (tests, specs, types, stories) and direct imports. |
| `exports` | Public declarations and barrel re-exports. |
| `impact` | Potentially affected consumers, call sites, and tests. |
| `error` | Error/exception origins and parsed stack trace frames. |
| `changes` | Currently modified/staged working-tree files (graceful git fallback). |
| `architecture` | Workspaces, manifests, entry points, OpenCode/NestJS hooks. |
| `routes` | Express/Fastify/Hono, Next.js, FastAPI/Flask, Django routes and React hooks. |
| `config` | Project config, env, build, and workspace files. |
| `callers` / `callees` | Incoming / outgoing calls with enclosing function names and call-site coordinates. |
| `references` | Callback, value, and non-call symbol references. |
| `trace` | Follow incoming calls breadth-first. Hop 1 calls the query symbol; hop 2 calls a hop-1 function. |
| `tests` | Find direct and indirect callers in test files. This is static mapping, not runtime coverage. |
| `changed-impact` | Start from files in Git status, include importers, and follow callers of functions in changed files. Use `*` for all changes. |
| `cycles` | Find cycles among resolved local module imports. Use `*` or a path keyword. |
| `unused` | Flag potentially unused non-exported functions. Use `*` to scan the scope. Verify before deleting. |

### Graph queries

Use `{"query":"validate","targetFile":"src/auth.ts","intent":"callers","match":"exact"}` to keep callers across the project while selecting one definition file. `references` includes calls and selected JS/TS value uses such as callbacks. Use `*` with `exports` to list public declarations. Exact identifier matching is case sensitive.

`complete` means the selected traversal and page finished. Static analysis can still miss indirect calls, runtime dispatch, unsupported files and generated code. Directory enumeration stops at 32,768 entries, the queue at 65,536, and a cursor can retain up to 100,000 counted facts. Narrow scope for capacity errors. Read `coverage` in JSON with `stats:true` when space permits. A clipped shard brief has a separate continuation cursor for more shard IDs. Restart the query on `stale_cursor`, `invalid_cursor` or `invalid_stamp`. Use `checkStale` for same-size, same-timestamp changes inside scanned windows.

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
STOP <complete|partial|steps|output|no_matches|invalid_scope|invalid_cursor|stale_cursor|invalid_stamp> [<used>/<steps>][ clipped]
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

- Read-only operation with `@opencode/plugin` and the compiler-backed TypeScript runtime dependency.
- The plugin requests `glob` for traversal and metadata and `read` for source contents. Git status/history run locally in the project; optional LSP probes depend on host capabilities.
- Path traversal and symlink protection via `lstat` + `realpath` (including optional `.carto-cache.json`).
- UTF-8 response budgets and traversal steps are bounded separately. Cancellation is cooperative; synchronous parsing can delay it.
- OpenCode calls use in-memory caches. Repository configuration cannot enable disk writes in the hosted tool. The internal standalone benchmark/test API retains opt-in metadata persistence.
- Graceful fail-open fallbacks when LSP capabilities or `git` history are unavailable.

## Compatibility

| `opencode-carto` | `@opencode/plugin` | Node / Bun |
| --- | --- | --- |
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
```

## License

MIT
