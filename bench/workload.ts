import { map } from "../src/map"
import { resolve } from "node:path"
import { traverse } from "./callers"

// Run each format in its own process so both start with empty Carto caches.
const root = resolve(process.argv[2] ?? ".")
const scope = process.argv[3] ?? "src"
const query = process.argv[4] ?? "loadCartoConfig"
const rounds = 20
if (!process.env.CARTO_WORKLOAD_CHILD) {
  const results = []
  for (const format of ["default", "pointer"]) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, root, scope, query], {
      env: { ...process.env, CARTO_WORKLOAD_CHILD: format },
    })
    if (child.exitCode) throw Error(child.stderr.toString())
    const result = JSON.parse(child.stdout.toString())
    results.push(result)
    console.log(result)
  }
  if (results[0].hits !== results[1].hits) throw Error("Format hit counts differ")
  console.log({ savedBytes: results[0].bytes - results[1].bytes })
} else {
  const format = process.env.CARTO_WORKLOAD_CHILD === "pointer" ? "pointer" : "default"
  const samples: number[] = []
  let expected: string | undefined
  let hits = 0
  let bytes = 0
  let pages = 0
  for (let round = 0; round <= rounds; round++) {
    const { rows, sample } = await traverse(map, root, { query, scope, format })
    samples.push(sample.ms)
    bytes = sample.bytes
    pages = sample.pages
    hits = rows.length
    const output = rows.join("\n")
    if (!hits || (expected !== undefined && expected !== output)) throw Error("Empty or unstable caller results")
    expected = output
  }
  const firstMs = samples.shift()
  samples.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      format,
      query,
      scope,
      rounds,
      hits,
      pages,
      bytes,
      firstMs,
      medianMs: (samples[9] + samples[10]) / 2,
      p95Ms: samples[18],
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  )
}
