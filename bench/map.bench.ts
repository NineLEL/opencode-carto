import { map, type Query } from "../src/map"
import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"

const root = process.cwd()
const allow = async () => {}

const files = (await readdir(join(root,"src"))).filter(name => name.endsWith(".ts"))
const sizes = await Promise.all(files.map(async name => (await stat(join(root,"src",name))).size))
const bytes = sizes.reduce((n,size) => n + size, 0)
const cases: [Query, string[]][] = [
  [{ query: "loadCartoConfig", intent: "trace" }, ["map calls src/config.ts:loadCartoConfig", "execute calls src/map.ts:map"]],
  [{ query: "map", intent: "callers", match: "exact" }, ["execute calls src/map.ts:map"]],
  [{ query: "loadCartoConfig", intent: "dependents", zoom: 2 }, ["imports src/config.ts", "calls? loadCartoConfig"]],
]

for (const [query, expected] of cases) {
  const times = []
  let out = ""
  for (let i=0; i<21; i++) {
    const start = performance.now()
    out = await map(root, { ...query, scope:"src", stats:true, preset:"full" }, allow, AbortSignal.timeout(10000))
    times.push(performance.now()-start)
    if (!expected.every(s => out.includes(s)) || !out.includes("STOP complete")) throw new Error(out)
  }
  const first = times.shift()!
  times.sort((a,b) => a-b)
  const size = Buffer.byteLength(out)
  console.log(JSON.stringify({ intent:query.intent, expectedHits:expected.length, files:out.match(/files=(\d+)/)?.[1],
    firstMs:+first.toFixed(2), warmMedianMs:+times[9].toFixed(2), warmP95Ms:+times[18].toFixed(2),
    sourceBytes:bytes, responseBytes:size, estimatedTokens:Math.ceil(size/4), reductionPercent:+(100*(1-size/bytes)).toFixed(2) }))
}
