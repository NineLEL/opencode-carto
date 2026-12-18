# opencode-carto

A tiny, zero-dependency, read-only code-mapping plugin for OpenCode. It adds a budget-bounded `carto` tool and a read-only `carto` subagent that locate entry points, symbols, imports, and potential call sites without dumping full files into context.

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
| `query` | `string` (1–200 chars) | *required* | Concise keywords or identifiers. |
| `scope` | `string` | repo root | Relative directory or single file using `/`. |
| `intent` | `"understand" \| "extend" \| "debug" \| "test"` | `"understand"` | Biases ranking toward entry points, registration/adapters, guards/errors, or tests. |
| `zoom` | `0 \| 1 \| 2` | `1` | `0` layout & manifests, `1` declarations, `2` declarations + imports + call hints. |
| `steps` | `integer` (1–64) | `24` | Max filesystem entries visited. |
| `bytes` | `integer` (128–2048) | `768` | Max UTF-8 response size including the `STOP` footer. |
| `ext` | `string[]` (max 12) | all supported | Optional file extensions to include (e.g. `["ts", "go"]`). |

### Output format

Each line is prefixed with its confidence level:

- `D` — Directly observed directory, source file, or manifest (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `tsconfig.json`, `pom.xml`, `build.gradle(.kts)`, `Gemfile`, `composer.json`).
- `H` — Heuristic match (declaration, class/Go receiver method, import edge, potential call site, or `truncated >32KB` notice).

Every response ends with a stop footer:

```text
STOP <complete|partial|steps|output|no_matches|invalid_scope> <used>/<steps>[ clipped]
```

## Subagent: `carto`

The plugin registers/configures a read-only `carto` subagent capped at `maxTokens: 512` and `steps <= 8`. It denies all tools by default and allows only:

`carto`, `read`, `glob`, `grep`, `aft_outline`, `aft_zoom`, `aft_callgraph`

## Features

- **Per-file diversity cap:** Caps directory searches at 3 hits per file in pass 1 (backfilling remaining slots in pass 2) so one noisy file cannot crowd out the rest of the repo. Single-file scopes are uncapped.
- **Token-aware scoring:** Splits camelCase, snake_case, and punctuation so exact token matches outrank prefix and substring matches.
- **`.gitignore` support:** Respects root and nested `.gitignore` rules (globs, directory-only `/`, `!negation`, escaped `\#`/`\!`) alongside built-in skip directories (`node_modules`, `dist`, `build`, `vendor`, `target`, etc.).
- **Multi-language parsing:** JS/TS (including bare class methods and `import`/`export`/`require`), Python (`def`/`class` and imports), Rust (`fn`/`struct`/`trait`/`mod`/`use`), and Go (`func`, receiver methods, single-line and `import (...)` blocks).
- **Safety:** Permission-checks every directory/file (`glob`/`read`), blocks path traversal and symlinks via `lstat` + `realpath`, skips binary files, caps reads at 32 KiB (emitting `truncated >32KB` when clipped), and honors `AbortSignal`.

## Development

```bash
bun run release:check   # typecheck + build + bun test
```

## License

MIT
