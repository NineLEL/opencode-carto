import { test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { map, type Query } from "../src/map"
let root: string
async function put(path: string, text: string) {
  const full = join(root, path)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, text)
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-561-"))
  await put(
    "src/lib/starboard/embed.ts",
    "export function buildStarboardEmbed(){}\nexport function buildStarboardEmbedExtra(){}",
  )
  await put(
    "src/index.ts",
    "import {buildStarboardEmbed} from './lib/starboard/embed'\nexport function applyStarCount(){buildStarboardEmbed()}",
  )
  await put("tests/starboard-embed.test.ts", "export function starboardEmbedTest(){}")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const run = (q: Query, session = "one") =>
  map(root, q, async () => {}, AbortSignal.timeout(15000), { session, readOnly: true })
test("filtered keyword and concept searches reach nested source before pagination", async () => {
  for (let i = 0; i < 35; i++) await put(`a${i}/x.ts`, "export const unrelated=1")
  for (const filters of [{ include: ["src/**"] }, { exclude: ["tests/**"] }])
    for (const intent of ["concept", "understand"] as const) {
      const page = await run({ query: "starboard embed builder", intent, ...filters })
      expect(page).toContain("buildStarboardEmbed")
      expect(page).not.toContain("tests/")
    }
})
test("quick wildcard lists directories and keeps explicit zoom", async () => {
  const q = { query: "*", preset: "quick" } as const
  expect(await run(q)).toContain("src/ directory")
  expect(await run(q)).toContain("tests/ directory")
  expect(await run({ ...q, zoom: 1 })).toContain("function applyStarCount")
})
test("exact shorthand excludes prefixes and explicit byte ceiling wins", async () => {
  const q = { query: "buildStarboardEmbed", intent: "exact", format: "json" } as const
  const result = JSON.parse(await run(q))
  expect(result.hits.map((h: { symbol: string }) => h.symbol)).toEqual(["buildStarboardEmbed"])
  expect(Buffer.byteLength(await run({ ...q, minBytes: 2048, bytes: 128 }))).toBeLessThanOrEqual(128)
  await put("many.ts", Array.from({ length: 12 }, (_, i) => `export function example${i}(){}`).join("\n"))
  expect(
    Buffer.byteLength(await run({ query: "example", format: "json", preset: "tiny", minBytes: 1500 })),
  ).toBeGreaterThan(384)
})
test("cold callers finish across 512 steps and path reuses facts with permission checks", async () => {
  for (let i = 0; i < 530; i += 10)
    await Promise.all(Array.from({ length: 10 }, (_, j) => put(`file${i + j}.ts`, `export const item${i + j}=1`)))
  const q = { query: "Who calls buildStarboardEmbed?", format: "json", stats: true, bytes: 2048 } as const
  const first = JSON.parse(await run(q))
  expect(first.stop).toBe("complete")
  expect(first.hits[0].symbol).toBe("applyStarCount")
  const second = JSON.parse(await run({ ...q, query: "How does applyStarCount reach buildStarboardEmbed?" }))
  expect(second.hits[0].file).toBe("src/index.ts")
  expect(second.stats.reused).toBeGreaterThan(512)
  expect(JSON.parse(await run({ ...q, steps: 3 })).stop).toBe("steps")
  await expect(
    map(
      root,
      q,
      async (action, path) => {
        if (action === "read" && path.endsWith("index.ts")) throw Error("denied")
      },
      AbortSignal.timeout(10000),
      { session: "one" },
    ),
  ).rejects.toThrow("denied")
}, 30000)
