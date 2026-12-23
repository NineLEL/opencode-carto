# Benchmarking & Workload Measurement Guide

This guide explains how to measure latency, memory usage, context payload size, accuracy, and cross-version regressions for `opencode-carto`.

---

## Available Benchmark Scripts

| Script | Command | What It Measures |
| --- | --- | --- |
| Core map benchmark | `bun run bench` (`--plot` to regenerate `bench/results.svg`) | First-run cold latency + 100 rotated warm rounds of `trace`, `callers`, and `dependents` on `src/`, reporting median, p95, p99, response bytes, and peak RSS. |
| Caller workload | `bun run bench:workload` | Fresh-process cold search + 20 warm rounds comparing `default` vs `pointer` output sizes, latency, and peak RSS. |
| Competitive comparison | `bun run bench:compare` (`--plot` to regenerate comparison SVGs) | Precision/recall/F1, UTF-8 context payload size, and latency vs `rg`, regex scanning, and TypeScript `ts.createProgram`. |
| Scale benchmark | `bun run bench:scale` | Complete paginated traversal of 10,000 generated Python files + 8-hop path lookup across 100,000 synthetic modules. |
| Accuracy regression | `bun run bench:accuracy` | Scores 210 labeled TypeScript caller fixtures (`precision` and `recall`). |
| Held-out accuracy | `bun run bench:heldout ../labels.json` | Evaluates independent labeled call sites and negative examples on external Git checkouts per language. |
| Paired A/B benchmark | `bun run bench:paired <baseline-checkout> [workload.json]` | Alternates 5 fresh-process batches (1 cold + 100 warm each) between two Carto checkouts and flags >10% regressions. |
| Seeded reliability | `bun run bench:reliability [startSeed] [endSeed] [mode]` | Stress-tests cursor/cache/staleness invariants across `disabled`, `memory`, `host`, and `persistent` modes. |

---

## Measuring Another Repository (`bench:workload`)

Run `bench/workload.ts` against any trusted local checkout by passing its directory, a relative `scope`, and a function name with known callers inside that scope:

```bash
bun bench/workload.ts ../my-app src loadSettings
```

How it works:
- Runs `default` and `pointer` formats in separate fresh Bun processes.
- Measures the first search separately (includes initial native parsing) followed by 20 warm searches with in-memory caches and the Rust `GraphStore` populated.
- Counts total UTF-8 bytes across every page including footers, verifies equal hit counts between formats, and reports process peak RSS.
- Reads local files directly (no OpenCode permission prompts). Narrow `scope` if a large tree exceeds 512 pages or 60 seconds.

---

## Paired Cross-Version Comparisons (`bench:paired`)

To compare a candidate checkout against a pinned baseline checkout on identical hardware:

1. Prepare a clean baseline checkout and run `bun install --frozen-lockfile` (and `bun run build:native` if comparing two v5+ Rust checkouts) in both trees.
2. Run the paired harness and save JSONL output outside the measured repositories:

```bash
bun run bench:paired ../carto-baseline > ../carto-paired.jsonl
```

### Customizing the Workload

The default workload in [bench/callers.json](../bench/callers.json) pins expected `default` and `pointer` caller rows for Carto's `src/`. For an external repository:
1. Copy `bench/callers.json` outside the measured repo.
2. Set `root` relative to your JSON file, plus `scope`, `query`, optional `targetFile`, and independently verified `expected.default` / `expected.pointer` rows.
3. Pass the custom JSON path as the second argument:

```bash
bun run bench:paired ../carto-baseline ../my-workload.json > ../paired-external.jsonl
```

### Methodology & Regression Rules

- **Alternating order:** Runs 5 batches per format, alternating baseline-first and candidate-first to neutralize OS page-cache drift.
- **Exactness first:** Every traversal must finish with `STOP complete`, fit within byte budgets, and match expected rows exactly (including confidence tags and zero duplicates). Any mismatch aborts the comparison immediately.
- **Metrics compared:** Medians across the 5 batches for `firstMs`, warm `p50Ms`, nearest-rank `p95Ms`, `p99Ms`, `peakRssKiB`, `pages`, and total `bytes`.
- **Threshold:** A >10% regression in `firstMs`, `p50Ms`, `p95Ms`, `peakRssKiB`, or `bytes` exits non-zero. A >10% `p99Ms` increase sets `reviewP99: true` for investigation.
- **Keep measurements clean:** Avoid running competing CPU/disk workloads (such as `bench:scale`) in parallel during timing benchmarks, and retain failed logs alongside reruns.

---

## Held-Out External Accuracy (`bench:heldout`)

To score Carto on external repositories with independently reviewed positive and negative labels:

```bash
bun run bench:heldout ../labels.json > ../accuracy.jsonl
```

Label file format (one-based coordinates, paths relative to the labels file):

```json
{
  "reviewer": "reviewer name",
  "projects": [
    {
      "repository": "owner/project",
      "root": "./project",
      "commit": "full 40-char git commit sha",
      "monorepo": true,
      "cases": [
        {
          "query": "save",
          "targetFile": "src/api.ts",
          "scope": "src",
          "positive": [
            { "file": "src/client.ts", "line": 3, "col": 1, "target": "src/api.ts:save" }
          ],
          "negative": [
            { "file": "src/client.ts", "line": 5, "col": 9, "target": "src/api.ts:save" }
          ]
        }
      ]
    }
  ]
}
```

The scorer verifies clean pinned Git commits, checks every expected hit by `(file, line, col, target)`, flags duplicates and wrong targets as false positives, separates heuristic (`H`) matches from resolved (`R`) matches, and reports per-language TP/FP/FN, precision, and recall.
