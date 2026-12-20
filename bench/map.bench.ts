import { map, type Query } from "../src/map"
import { readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { plot, type Measurement } from "./plot"

const root = process.cwd()
const allow = async () => {}

const files = (await readdir(join(root, "src"))).filter((name) => name.endsWith(".ts"))
const sizes = await Promise.all(files.map(async (name) => (await stat(join(root, "src", name))).size))
const bytes = sizes.reduce((n, size) => n + size, 0)
const cases: [Query, string[]][] = [
  [
    { query: "loadCartoConfig", intent: "trace" },
    ["map calls src/config.ts:loadCartoConfig", "execute calls src/map.ts:map"],
  ],
  [{ query: "map", intent: "callers", match: "exact" }, ["execute calls src/map.ts:map"]],
  [{ query: "loadCartoConfig", intent: "dependents", zoom: 2 }, ["imports src/config.ts", "calls? loadCartoConfig"]],
]

const runs = 100
const results: Measurement[] = []
const samples = cases.map(() => ({ times: [] as number[], size: 0 }))
// Rotate the starting query each round to distribute transient machine load.
for (let round = 0; round <= runs; round++) {
  for (let j = 0; j < cases.length; j++) {
    const index = (round + j) % cases.length
    const [query, expected] = cases[index]
    const sample = samples[index]
    const start = performance.now()
    const out = await map(
      root,
      { ...query, scope: "src", stats: true, preset: "full" },
      allow,
      AbortSignal.timeout(10000),
    )
    sample.times.push(performance.now() - start)
    if (
      !expected.every((s) => out.includes(s)) ||
      !out.includes("STOP complete") ||
      Number(out.match(/files=(\d+)/)?.[1]) !== files.length
    )
      throw new Error(out)
    if (round) sample.size = Math.max(sample.size, Buffer.byteLength(out))
  }
}
for (const [i, [query, expected]] of cases.entries()) {
  const { times, size } = samples[i]
  const first = times.shift()!
  times.sort((a, b) => a - b)
  const median = (times[runs / 2 - 1] + times[runs / 2]) / 2
  const p95 = times[Math.ceil(runs * 0.95) - 1]
  const result = {
    intent: query.intent!,
    warmMedianMs: +median.toFixed(2),
    warmP95Ms: +p95.toFixed(2),
    responseBytes: size,
  }
  results.push(result)
  console.log(
    JSON.stringify({
      ...result,
      warmP99Ms: +times[Math.ceil(runs * 0.99) - 1].toFixed(2),
      peakProcessRssKiB: process.resourceUsage().maxRSS,
      expectedHits: expected.length,
      files: files.length,
      runs,
      firstMs: +first.toFixed(2),
      sourceBytes: bytes,
      estimatedTokens: Math.ceil(size / 4),
      reductionPercent: +(100 * (1 - size / bytes)).toFixed(2),
    }),
  )
}
if (process.argv.includes("--plot")) {
  await writeFile(join(root, "bench", "results.svg"), plot(results, runs, files.length))
}
