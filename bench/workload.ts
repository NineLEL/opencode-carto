import { map, type Query } from "../src/map"
import { resolve } from "node:path"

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
  const input: Query = { query, scope, format, intent: "callers", match: "exact", preset: "full" }
  const samples: number[] = []
  let expected: string | undefined
  let hits = 0
  let bytes = 0
  let pages = 0
  for (let round = 0; round <= rounds; round++) {
    const start = performance.now()
    const signal = AbortSignal.timeout(60000)
    const rows: string[] = []
    let cursor: string | undefined
    bytes = 0
    pages = 0
    do {
      if (++pages > 512) throw Error("Narrow the workload scope")
      const page = await map(root, { ...input, cursor }, async () => {}, signal, { readOnly: true })
      const size = Buffer.byteLength(page)
      if (size > 2048) throw Error("Page exceeded 2048 bytes")
      bytes += size
      rows.push(...page.split("\n").filter((row) => /^[DRH] /.test(row)))
      cursor = /^NEXT cursor=(\S+)/m.exec(page)?.[1]
      if (!cursor && !/^STOP complete\b/m.test(page)) throw Error(page)
    } while (cursor)
    samples.push(performance.now() - start)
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
