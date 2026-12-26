# Cache mutation checks

Run `bun test test/cache-mutations.test.ts` after building native bindings. Each case warms a caller graph, keeps a paginated result open, changes one input and compares another query in that session with a fresh session. The suite also checks `since` with `checkStale: true` and cursor rejection. File stamps cover scanned source windows; resolver configuration is checked separately through graph snapshots. The equal-size rewrite restores mtime explicitly; the OS controls ctime.

# Scripted evaluation

Run `bun run build:native` and `bun bench/roadmap.ts` from the repository root. The 5.5.0 baseline in `docs/roadmap-550.json` uses the clean `main` revision recorded there, with only this harness added. To repeat on that revision, copy `bench/roadmap.ts` into its `bench` directory. Keep the labels, fixture and budgets fixed. The existing paired and held-out benchmarks remain separate release checks.

Each of five fresh Bun processes times its first caller query after fixture creation and module loading. After one traversal of the suite, each runs 25 warm repetitions. Nearest-rank p95 includes pagination, JSON parsing and UTF-8 accounting. These are wall-clock samples on a small local fixture; host load and filesystem caching affect them. Cold measures first query latency, excluding process startup.

Labels use unique file and line coordinates per task. All unexpected sites count against precision; `forbidden` singles out known traps. Caller recall and resolved precision cover the caller pair only. A null ratio means no denominator. The positive investigation finds the entry, traces both hops to storage and locates its test; the disconnected path targets a different same-name function. Context counts the full JSON responses to those three positive queries, including metadata, and calls count every page. These are scripted map calls, with no model or live agent. Results show the first pass; `stable` compares its labels and costs across processes. Inspect misses and extras even when the focused harness tests pass.
