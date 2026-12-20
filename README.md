# opencode-carto

Stable, zero-dependency, read-only repository intelligence plugin for OpenCode. Adds a budget-bounded `carto` tool and a read-only `carto` subagent that locate entry points, symbols, resolved imports, call hints, error origins, routes, and configs without dumping full files into context.

## Install

```bash
bun add opencode-carto
# or
npm install opencode-carto
```

Register `opencode-carto` in your OpenCode plugin configuration.

## Tool: `carto`

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` (1–200 chars) | *required* | Concise keywords, identifiers, or stack trace fragment. |
| `scope` | `string` | repo root | Relative directory or single file (`/` or `\` normalized; traversal blocked). |
| `intent` | see below | `"understand"` | Biases ranking and extraction toward the task goal. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout/manifests, `1` declarations, `2` declarations + imports + call hints. |
| `preset` | `"tiny" \| "quick" \| "normal" \| "deep" \| "full" \| "auto"` | `"normal"` | Budget preset controlling default `steps`, `bytes`, and row cap (`"auto"` enables adaptive sizing). |
| `steps` | `integer` (1–64) | preset | Max filesystem entries visited (hard ceiling when `adaptive` / `"auto"`). |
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
| `sample` | `"head" \| "tail"` | automatic | Explicit samples and positive byte offsets use 32 KiB. Otherwise zoom 2 and relationship queries read up to 128 KiB from the start; other searches read up to 32 KiB. |
| `compact` | `boolean` | `false` | Factor out shared directory prefix (`@ dir/`). |
| `stats` | `boolean` | `false` | Append `STATS dirs=.. files=.. hits=..`. |
| `shards` | `integer` (1–8) | `1` | Partition candidate scope into disjoint `NEXT cursor=...` shard briefs. |
| `format` | `"default" \| "pointer"` | `"default"` | `"pointer"` emits compact `<D\|R\|H> <path>:<line>[:<col>] <symbol?>` rows without prose, signatures, or peeks. |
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

### Confidence markers & footers

- `D` — Directly observed directory, file, manifest, workspace, config, or changed file.
- `R` — Resolved local import, re-export, or companion-file relationship (supports relative paths and `tsconfig.json` `paths` aliases).
- `H` — Heuristic match (declaration, signature, call hint, unresolved import, framework hit, stack frame, error origin, or a truncation notice such as `truncated >128KB`).

Every response ends with:

```text
STOP <complete|partial|steps|output|no_matches|invalid_scope> <used>/<steps>[ clipped]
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
    "persistent": false,
    "maxAgeMs": 86400000
  }
}
```

`.cartoignore` is supported alongside `.gitignore` (root and nested directories).

## Safety guarantees

- Read-only operation with zero extra runtime dependencies (`@opencode/plugin` only).
- Permission checks (`glob` / `read`) on every filesystem access, including cached reads and optional LSP verification.
- Path traversal and symlink protection via `lstat` + `realpath` (including optional `.carto-cache.json`).
- Strict UTF-8 byte and step budgets, `AbortSignal` support throughout, deterministic ordering.
- No network requests, no background services, no persistent cache by default (opt-in via `cache.persistent: true`, storing metadata only with atomic writes).
- Graceful fail-open fallbacks when LSP capabilities or `git` history are unavailable.

## Compatibility

| `opencode-carto` | `@opencode/plugin` | Node / Bun |
| --- | --- | --- |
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
bun run bench/map.bench.ts
```

## License

MIT
