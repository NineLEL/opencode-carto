import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

test("definition suggestions rank identifier boundaries with prefixes before taking three", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-rank-"))
  try {
    const files = {
      "a.bench.ts": "export const cartoHits = 0",
      "b.test.ts": "export const cartoStub = 0",
      "lib.ts":
        "export function loadCartoConfig() {}\nexport interface CartoConfig {}\nexport interface CartoNative {}",
      "words.ts": "export const read_carto_config = 1\nexport class ParseCartoConfig {}\nconst discartography = 0",
      "one.ts": "export interface WidgetOptions {}\nexport interface WidgetOptions {}",
      "two.ts": "export interface WidgetOptions {}",
    }
    for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text)
    const run = async (term: string, options: Partial<Query> = {}) => {
      const raw = await map(
        root,
        { query: `Where is ${term} defined?`, format: "json", ...options },
        async () => {},
        new AbortController().signal,
      )
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(options.bytes ?? 768)
      return JSON.parse(raw)
    }
    const page = await run("Carto")
    expect(page.hits).toEqual([])
    expect(page.suggestions).toEqual([
      { symbol: "CartoConfig", file: "lib.ts", line: 2 },
      { symbol: "CartoNative", file: "lib.ts", line: 3 },
      { symbol: "loadCartoConfig", file: "lib.ts", line: 1 },
    ])
    expect((await run("Carto", { scope: "words.ts" })).suggestions).toEqual([
      { symbol: "read_carto_config", file: "words.ts", line: 1 },
      { symbol: "ParseCartoConfig", file: "words.ts", line: 2 },
    ])
    expect((await run("Carto", { scope: "a.bench.ts" })).suggestions[0].symbol).toBe("cartoHits")
    expect((await run("CartoConfig", { kind: ["function"] })).suggestions[0].symbol).toBe("loadCartoConfig")
    expect((await run("CartoConfig")).suggestions).toBeUndefined()
    expect((await run("Widget")).suggestions).toEqual([
      { symbol: "WidgetOptions", file: "one.ts", line: 1 },
      { symbol: "WidgetOptions", file: "two.ts", line: 1 },
    ])
    expect((await run("Carto", { bytes: 128 })).suggestions).toEqual(page.suggestions.slice(0, 1))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("implicit definition misses suggest filtered names only on the last traversal page", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-def-"))
  try {
    for (const dir of ["bench", "src", "test"]) {
      await mkdir(join(root, dir))
      await writeFile(
        join(root, dir, "例.ts"),
        `export function example() {\n return '你好'\n}\nexport interface CartoConfig {}\nexport interface CartoNative {}\n`,
      )
    }
    const query = "Where is Carto defined?"
    const run = (q: Partial<Query>) => map(root, { query, ...q }, async () => {}, new AbortController().signal)
    const first = JSON.parse(await run({ format: "json", steps: 1 }))
    expect(first.suggestions).toBeUndefined()
    expect(first.cursor).toBeTruthy()
    const last = JSON.parse(await run({ cursor: first.cursor, steps: 64 }))
    expect(last.stop).toBe("no_matches")
    expect(last.hits).toEqual([])
    expect(last.suggestions).toEqual([
      { symbol: "CartoConfig", file: "src/例.ts", line: 4 },
      { symbol: "CartoNative", file: "src/例.ts", line: 5 },
    ])
    expect(await run({ scope: "bench" })).toContain("HINT Try CartoConfig bench/例.ts:4")
    expect(await run({ match: "exact" })).not.toContain("CartoConfig")
    expect(await run({ query: "Where is CrtCfg defined?" })).toContain("HINT Try CartoConfig")
    expect(await run({ kind: ["function"] })).not.toContain("CartoConfig")
    expect(await run({ match: "prefix" })).toContain("R src/例.ts:4")
    const exact = "Where is example defined?"
    expect((await run({ query: exact })).startsWith("R src/例.ts:1")).toBe(true)
    expect(await run({ query: exact, scope: "src", bytes: 512 })).toContain("你好")
    expect(await run({ query: exact, scope: "src", peek: 0 })).not.toContain("你好")
    for (const format of ["default", "json"] as const) {
      const locations: string[] = []
      let cursor: string | undefined
      const bytes = format === "json" ? 215 : 128
      do {
        const raw: string = await run({ query: exact, cursor, format, bytes })
        expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(bytes)
        expect(raw).not.toContain("�")
        const page = format === "json" ? JSON.parse(raw) : undefined
        const files = page
          ? page.hits.map((h: { file: string }) => h.file)
          : Array.from(raw.matchAll(/^R (.*?):/gm), (m) => m[1])
        expect(files.length).toBeGreaterThan(0)
        locations.push(...files)
        expect(locations.length).toBeLessThanOrEqual(3)
        cursor = page ? page.cursor : /NEXT cursor=(\S+)/.exec(raw)?.[1]
      } while (cursor)
      expect(locations.sort()).toEqual(["bench/例.ts", "src/例.ts", "test/例.ts"])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
