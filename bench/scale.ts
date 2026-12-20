import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map } from "../src/map"
import { analyze, type GraphFile } from "../src/graph"

const root = await mkdtemp(join(tmpdir(), "carto-scale-"))
try {
  const count = 10000
  for (let i = 0; i < count; i += 50)
    await Promise.all(
      Array.from({ length: 50 }, (_, j) => writeFile(join(root, `mod${i + j}.py`), `def item${i + j}(): pass\n`)),
    )
  const start = performance.now()
  let cursor: string | undefined,
    pages = 0,
    files = 0,
    permissions = 0
  const hits: string[] = []
  do {
    const raw = await map(
      root,
      { query: "item9999", match: "exact", format: "json", preset: "full", stats: true, cursor },
      async () => {
        permissions++
      },
      AbortSignal.timeout(60000),
    )
    const result = JSON.parse(raw)
    if (!result.stats || !["steps", "complete", "no_matches"].includes(result.stop) || ++pages > 200) throw Error(raw)
    files = result.stats.files
    cursor = result.cursor
    for (const hit of result.hits) hits.push(hit.file)
  } while (cursor)
  if (files !== count || hits.join() !== "mod9999.py") throw Error(JSON.stringify({ files, hits }))
  console.log({ files, pages, permissions, ms: Math.round(performance.now() - start), rss: process.memoryUsage().rss })
} finally {
  await rm(root, { recursive: true, force: true })
}

const files: GraphFile[] = Array.from({ length: 100000 }, (_, i) => ({
  file: `m${i}.ts`,
  calls: [],
  symbols: [],
  imports: i ? [{ specifier: `./m${i - 1}`, line: 1, target: `m${i - 1}.ts` }] : [],
}))
const start = performance.now()
const route = analyze(
  files,
  "module-path",
  (s) => s === "m99999.ts",
  8,
  new Set(),
  false,
  undefined,
  undefined,
  false,
  { to: "m99991.ts" },
)
if (route.length !== 8) throw Error("incorrect route")
console.log({
  syntheticModules: files.length,
  hops: route.length,
  ms: Math.round(performance.now() - start),
  rss: process.memoryUsage().rss,
})
