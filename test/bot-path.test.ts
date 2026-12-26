import { test, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"
test("event to manager across helpers, nested module paths and cycle diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-route-"))
  const run = async (q: Query) =>
    JSON.parse(await map(root, { ...q, format: "json", bytes: 2048 }, async () => {}, AbortSignal.timeout(10000)))
  try {
    await Bun.write(
      join(root, "src/events/messageCreate.ts"),
      "class WordForgeManager {static play(){}}\nfunction relay(){WordForgeManager.play()}\nexport function execute(){relay()}",
    )
    const query = "How does messageCreate reach WordForgeManager?"
    const result = await run({ query, to: "WordForgeManager" })
    expect(result.hits.map((h: { symbol: string }) => h.symbol)).toEqual(["execute", "relay"])
    expect(result.hits.map((h: { conf: string }) => h.conf)).toEqual(["H", "H"])
    expect((await run({ query, depth: 1 })).hits).toEqual([])
    for (const [file, next] of [
      ["index", "a"],
      ["a", "b"],
      ["b", "c"],
      ["c", "lib/Manager"],
    ])
      await Bun.write(join(root, `src/${file}.ts`), `import './${next}'`)
    await Bun.write(join(root, "src/lib/Manager.ts"), "export class Manager {}")
    const q = { query: "src/index.ts", intent: "module-path", to: "Manager.ts" } as const
    expect((await run(q)).hits).toHaveLength(4)
    expect((await run({ ...q, depth: 3 })).hits).toEqual([])
    const cycles = { query: "cycles", intent: "cycles" } as const
    expect((await run(cycles)).hint).toContain("value-import cycles")
    await Bun.write(join(root, "src/lib/Manager.ts"), "import '../index'")
    expect((await run(cycles)).hits[0].kind).toBe("cycle")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
