import assert from "node:assert/strict"
import { mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type MapOptions, type Query } from "../src/map"
import { peekCursor, takeCursor } from "../src/budget"

const modes = ["disabled", "memory", "host", "persistent"] as const
type Mode = (typeof modes)[number]
const query = "Who calls save?"
const allow = async () => {}

// Vary names, work per page, and which caller changes. A seed always rebuilds
// the same repository and runs the same operations, even when replayed alone.
async function exercise(seed: number, mode: Mode) {
  const root = await mkdtemp(join(tmpdir(), "carto-reliability-"))
  const facts = new Map<string, string>()
  const session = `main-${seed}`
  const options: MapOptions =
    mode === "persistent"
      ? {}
      : {
          readOnly: true,
          session,
          indexStorage:
            mode === "host"
              ? { get: async (key) => facts.get(key), set: async (key, value) => facts.set(key, value) }
              : undefined,
        }
  const signal = AbortSignal.timeout(60000)
  const source = (name: string, call = "save") =>
    `import {save,skip} from './api'\nexport function ${name}(){${call}()}`
  const names = Array.from({ length: 3 + (seed % 3) }, (_, i) => `caller${seed}_${i}`)
  const name = names[seed % names.length]
  const path = join(root, `${name}.ts`)
  const page = async (input: Query, opt = options, check: Parameters<typeof map>[2] = allow, abort = signal) => {
    const raw = await map(root, { format: "json", ...input }, check, abort, opt)
    assert.ok(Buffer.byteLength(raw) <= (input.bytes ?? 2048))
    return JSON.parse(raw)
  }
  const start = async () => {
    const p = await page({ query, steps: 1 + (seed % 2), bytes: 384, checkStale: true })
    assert.equal(p.stop, "steps")
    assert.ok(p.cursor)
    return p.cursor as string
  }
  const resume = (cursor: string) => page({ query, cursor })
  const verify = async (missing = false) => {
    const expected = names
      .filter((n) => !missing || n !== name)
      .map((n) => `${n}.ts`)
      .sort()
    const fresh = await page(
      { query, checkStale: true, preset: "full" },
      { session: `fresh-${crypto.randomUUID()}`, readOnly: true },
    )
    assert.equal(fresh.stop, "complete")
    assert.deepEqual(fresh.hits.map((h: { file: string }) => h.file).sort(), expected)
    const hits = []
    let p = await page({ query, checkStale: true, steps: 2, bytes: 384 })
    for (let i = 0; i < 32; i++) {
      hits.push(...p.hits)
      if (!p.cursor) break
      p = await resume(p.cursor)
    }
    assert.equal(p.stop, "complete")
    assert.deepEqual(hits, fresh.hits)
  }
  const invalidate = async (change: () => Promise<void>) => {
    // Finish scanning, leaving deferred hits for a resume on a known snapshot.
    const p = await page({ query, steps: 64, bytes: 300, checkStale: true })
    assert.ok(p.cursor)
    await change()
    const stale = await resume(p.cursor)
    assert.equal(stale.stop, "stale_cursor")
    assert.match(stale.hint, /Restart without cursor/)
    takeCursor(p.cursor)
  }
  try {
    await writeFile(
      join(root, ".carto.json"),
      JSON.stringify({ cache: { enabled: mode !== "disabled", persistent: mode === "persistent", maxEntries: 2 } }),
    )
    await writeFile(join(root, "api.ts"), "export function save(){}\nexport function skip(){}")
    for (const n of names) await writeFile(join(root, n + ".ts"), source(n))
    if (mode === "persistent") {
      const request: Query = { query: "save", intent: "understand", match: "exact", steps: 64, bytes: 2048 }
      const cold = await page(request)
      assert.ok((await stat(join(root, ".carto-cache.json"))).size > 0)
      assert.deepEqual((await page(request)).hits, cold.hits)
    }
    await Promise.all([
      verify(),
      page({ query: "Who calls skip?", steps: 64 }, { session: "other", readOnly: true }).then((p) =>
        assert.equal(p.stop, "no_matches"),
      ),
    ])
    if (mode === "host") assert.ok(facts.size > 0)
    const cursor = await start()
    const foreign = await page({ query, cursor }, { session: "other", readOnly: true })
    assert.equal(foreign.stop, "invalid_cursor")
    const before = new AbortController()
    await assert.rejects(
      page({ query, cursor }, options, async () => before.abort(Error("before")), before.signal),
      /before/,
    )
    assert.ok(peekCursor(cursor))
    const pair = await Promise.all([resume(cursor), resume(cursor)])
    assert.equal(pair.filter((p) => p.stop === "invalid_cursor").length, 1)
    const next = pair.find((p) => p.cursor)?.cursor
    assert.ok(next)
    const after = new AbortController()
    await assert.rejects(
      page(
        { query, cursor: next },
        options,
        async () => {
          if (!peekCursor(next)) after.abort(Error("after"))
        },
        after.signal,
      ),
      /after/,
    )
    assert.equal((await resume(next)).stop, "invalid_cursor")
    await verify()
    const timestamp = new Date(1700000000000 + seed * 1000)
    await utimes(path, timestamp, timestamp)
    const original = await stat(path)
    await invalidate(async () => {
      await writeFile(path, source(name, "skip"))
      await utimes(path, timestamp, timestamp)
      const edited = await stat(path)
      assert.equal(edited.mtimeMs, original.mtimeMs)
      assert.equal(edited.size, original.size)
    })
    await verify(true)
    const moved = join(root, "moved.ts")
    await invalidate(() => rename(path, moved))
    await verify(true)
    await invalidate(() => rm(moved))
    await verify(true)
    await invalidate(() => writeFile(path, source(name)))
    await verify()
    // Exercise eviction through public queries. The retained cursor cap is 64.
    const oldest = await start()
    const retained = []
    for (let i = 0; i < 64; i++) retained.push(await start())
    assert.equal((await resume(oldest)).stop, "invalid_cursor")
    for (const id of retained) assert.ok(takeCursor(id))
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main) {
  const [countArg = "100", seedArg = "1", selected] = process.argv.slice(2)
  const count = Number(countArg),
    start = Number(seedArg)
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    !Number.isSafeInteger(start + count) ||
    (selected !== undefined && !modes.some((mode) => mode === selected))
  )
    throw Error("Usage: bun run bench:reliability [count] [first seed] [disabled|memory|host|persistent]")
  for (const mode of modes) {
    if (selected && selected !== mode) continue
    for (let seed = start; seed < start + count; seed++) {
      try {
        await exercise(seed, mode)
        console.log(JSON.stringify({ seed, mode, pass: true }))
      } catch (error) {
        console.log(
          JSON.stringify({
            seed,
            mode,
            pass: false,
            reproduce: `bun run bench:reliability 1 ${seed} ${mode}`,
            error: error instanceof Error ? error.stack : String(error),
          }),
        )
        throw error
      }
    }
  }
}
