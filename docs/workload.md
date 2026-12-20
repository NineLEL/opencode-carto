# Measuring a caller search

Run `bun bench/workload.ts` from Carto's checkout. To measure another trusted checkout, pass its path, a folder relative to that checkout and a function with known callers: `bun bench/workload.ts ../my-app src loadSettings`. Keep definitions and callers in scope. This standalone script reads local source directly, without OpenCode permission prompts.

Each output format gets a fresh process. The first search includes Carto's initial parsing. The next 20 measure repeat queries with in-memory caches available. The OS file cache can stay warm across processes. Peak RSS covers the process lifetime. Bytes include every page and footer for the final traversal. A negative saving means pointer output used more bytes. Compare repeated runs on the same machine. Repeat with a narrower scope if the traversal exceeds 512 pages or 60 seconds.

The benchmark checks stable rows within each format and equal hit counts between formats. Verify the expected callers separately. For synthetic scale checks run `bun run bench:scale`.
