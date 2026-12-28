# Carto Quality & Verification Guide

This document describes the automated test suites, accuracy benchmarks, reliability stress checks, and release verification pipeline for `opencode-carto`. The v5.0.0 measurements below are historical. See [external benchmark](corpus.md) for pinned checkout instructions. *(For the historical v4.0.0 acceptance checklist, see [v4-acceptance.md](v4-acceptance.md).)*

---

## Verification Layers

| Command | Scope | What It Verifies |
| --- | --- | --- |
| `bun run test:rust` | Rust workspace (`crates/carto-core`, `crates/carto-napi`) | Native tests covering `oxc` syntax & multi-file semantic analysis, truncated-file recovery, `GraphStore` caching, glob/ignore rules, UTF-16 coordinates, scanner languages, SHA-256 stamps, tsconfig JSONC, Git parsers, and scope/peek helpers. |
| `bun run lint` | `oxlint --deny-warnings src test bench` | Zero warnings and zero errors across all TS/JS sources, tests, and benchmarks. |
| `bun run format:check` | `prettier --check` | Consistent formatting across `src/`, `test/`, `bench/`, and `scripts/`. |
| `bun run typecheck` | `tsc --noEmit` | Strict TypeScript type safety across `src/` and `test/`. |
| `bun test` | `test/*.test.ts` | Integration, security, pagination, dispatch, barrel, question, and contract tests. |
| `bun run bench:accuracy` | `bench/accuracy.ts` | 210 labeled TypeScript call-site examples (10 hand-written + 200 generated combinations of import styles, call forms, and lexical contexts); requires **precision 1.00** and **recall 1.00**. |
| `bun run release:verify` | `release:check` + `bench/installed.ts` | Packs the built package (including `dist/` and `native/*.node`), installs it into an isolated temp project with **zero `typescript` runtime dependency**, and runs OpenCode plugin host tests against the installed package. |
| `node bench/smoke.mjs` | Node.js 20, 22, 24 | Packs, installs, and exercises the native N-API addon under Node.js (verifying Node-API ABI compatibility outside Bun). |
| `bun bench/installed.ts --live 2.6.2 2.6.7` | Live OpenCode V2 CLI hosts | Installs pinned OpenCode V2 platform binaries in temp dirs and tests tool/agent registration, caller coordinates, permission denial, cancellation, reload, and cleanup. |
| `bun run bench:reliability` | `bench/reliability.ts` | Seeded stress harness across 4 cache modes (`disabled`, `memory`, `host`, `persistent`) checking concurrent sessions, conflicting resumes, cancellation, same-size/same-mtime edits, renames, deletions, recreations, eviction, and fresh-scan parity. |
| `bun run bench:scale` | `bench/scale.ts` | Complete paginated traversal of 10,000 synthetic Python files + 8-hop shortest path lookup in a 100,000-module synthetic graph. |

---

## v5.0.0 Reference Baseline

Measured on Windows x64 (`Bun 1.4.5`, `rustc 1.99.1`, `opencode-carto@5.0.0`):

- **Rust unit tests:** 22 passed, 0 failed
- **Bun test suite:** 183 passed, 0 failed, 2,398 assertions (`~9.9s`)
- **Accuracy suite:** 210 examples, 85 expected, 85 actual, precision `1.0`, recall `1.0`
- **Installed package tests:** 6 passed, 0 failed, 105 assertions (`~425ms`)
- **Reliability smoke (`seed=1`):** 4/4 modes passed (`disabled`, `memory`, `host`, `persistent`)
- **Bundle size:** `dist/index.js` = `96.28 KB` (down from `157.53 KB` in `v4.0.0`)

### Latency & Memory Comparison (`bun run bench` on `src/`)

| Query | v4.0.0 Cold | v5.0.0 Cold | v4.0.0 Warm p95 / p99 | v5.0.0 Warm p95 / p99 | Response Bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| `trace` (`loadCartoConfig`) | `631.56 ms` | **`76.59 ms`** | `18.37` / `28.08 ms` | **`14.69` / `15.89 ms`** | `198 B` |
| `callers` (`map`) | `22.08 ms` | **`15.89 ms`** | `17.04` / `19.50 ms` | **`14.59` / `18.54 ms`** | `135 B` |
| `dependents` (`loadCartoConfig`) | `15.09 ms` | **`14.74 ms`** | `19.72` / `29.41 ms` | **`17.31` / `19.85 ms`** | `143 B` |
| **Peak Process RSS** | `267,312 KiB` | **`178,224 KiB`** | — | — | **-89 MiB (-33%)** |

---

## Contract Invariants Enforced by Tests

- **Intent Table Parity (`test/contracts.test.ts`):** Every runtime intent in `validIntents` must be documented in `README.md`'s `### Intents` table, `CHANGELOG.md` must lead with the current `package.json` version, and all presets must fit published byte/step ceilings.
- **Exact Budget & JSON Validity:** Every public intent is tested at minimum (`128 B`) and maximum (`2048 B`) budgets across `default`, `pointer`, and `json` formats — verifying valid UTF-8, valid JSON, and zero silent truncation.
- **Security & Isolation:** Denied `glob`/`read` permissions must block metadata, content, workspace resolution, negative caches, and LSP probes. Foreign or stale cursors cannot leak cross-session data.
- **Truncated-Window Recovery:** When a large JS/TS file is clipped at a 32 KiB head boundary mid-block, `oxc_parser` diagnostics trigger scanner fallback recovery so top-level declarations remain visible while reporting `incomplete: true`.

---

## CI Matrix

`.github/workflows/ci.yml` runs on every push and pull request:
- **`check` (`ubuntu-latest`, `windows-latest`):** Rust stable + Bun 1.4.5 -> `release:verify`, live OpenCode V2 host tests (`2.6.2` & `2.6.7`), `bench:reliability 1`, `bench`, `bench:workload`, and (on Linux) `bench:scale`.
- **`package` (`ubuntu-latest`, Node 20, 22, 24):** Compiles `carto-napi` + `dist/` and runs `node bench/smoke.mjs`.
