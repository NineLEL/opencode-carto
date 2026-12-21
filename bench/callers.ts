import type { map, Query } from "../src/map"

export type CallerQuery = Pick<Query, "query" | "scope" | "targetFile"> & { format: "default" | "pointer" }

// Pass the implementation in so a measurement process loads only the version it times.
export async function traverse(search: typeof map, root: string, input: CallerQuery) {
  const start = performance.now()
  const signal = AbortSignal.timeout(60000)
  const rows: string[] = []
  let cursor: string | undefined
  let bytes = 0
  let pages = 0
  do {
    if (++pages > 512) throw Error("Narrow the workload scope")
    const page = await search(
      root,
      { ...input, intent: "callers", match: "exact", preset: "full", cursor },
      async () => {},
      signal,
      { readOnly: true },
    )
    const size = Buffer.byteLength(page)
    if (size > 2048) throw Error("Page exceeded 2048 bytes")
    bytes += size
    rows.push(...page.split("\n").filter((row) => /^[DRH] /.test(row)))
    cursor = /^NEXT cursor=(\S+)/m.exec(page)?.[1]
    const stop = /^STOP (\w+)/m.exec(page)?.[1]
    if (cursor ? stop !== "steps" && stop !== "output" : stop !== "complete") throw Error(page)
  } while (cursor)
  return { rows, sample: { ms: performance.now() - start, bytes, pages } }
}
