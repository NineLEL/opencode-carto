# Measuring a caller search

Run `bun bench/workload.ts` from Carto's checkout. To measure another trusted checkout, pass its path, a folder relative to that checkout and a function with known callers: `bun bench/workload.ts ../my-app src loadSettings`. Keep definitions and callers in scope. This standalone script reads local source directly, without OpenCode permission prompts.

Each output format gets a fresh process. The first search includes Carto's initial parsing. The next 20 measure repeat queries with in-memory caches available. The OS file cache can stay warm across processes. Peak RSS covers the process lifetime. Bytes include every page and footer for the final traversal. A negative saving means pointer output used more bytes. Compare repeated runs on the same machine. Repeat with a narrower scope if the traversal exceeds 512 pages or 60 seconds.

The benchmark checks stable rows within each format and equal hit counts between formats. Verify the expected callers separately. For synthetic scale checks run `bun run bench:scale`.

## Paired 4.0 measurements

Use a clean, separate Git checkout of 3.2.7 (`ef34cb7`) and install dependencies with `bun install --frozen-lockfile` in both checkouts. From the candidate checkout run:

```sh
bun run bench:paired ../carto-3.2.7 > ../carto-paired.jsonl
```

Both implementations search the **same** source tree. The default [workload](../bench/callers.json) pins the expected rows for Carto's `src`. For each trusted external Git checkout, copy the JSON, set `root` relative to the JSON file, select `scope`, `query` and optionally `targetFile`, and independently verify the ordered caller rows in both formats before measuring. Pass the file as the second argument. Keep logs outside the measured trees. Use clean, fixed revisions for release evidence; the plan flags local edits. The script imports source from the two Carto checkouts and reads the workload directly, without OpenCode permission prompts.

Each format gets five pairs of fresh Bun processes, alternating which version runs first. Each process runs one first search and 100 warm searches with exact matching and the full preset. The script checks every traversal against the expected rows, including confidence and duplicates, and requires complete pagination. A changed answer stops the comparison. Preserve the failed log and agree on a separate absolute budget before measuring changed answers.

Save stdout as JSON Lines and retain stderr with the report. The plan records revisions, workload, machine and runtime. Each batch contains the first sample followed by all warm samples (`ms`, `pages`, UTF-8 `bytes` including footers) and peak process RSS in KiB. The comparison reports medians across batches: first-search time, warm median and nearest-rank p95/p99, peak RSS, and maximum pages and bytes per traversal. A regression over 10% in first-search time, warm median, p95, RSS or bytes sets a failing exit code. Investigate `reviewP99: true` separately. The OS cache may stay warm. Keep failed runs and repeat on the same machine without competing workloads.
