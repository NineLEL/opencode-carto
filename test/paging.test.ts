import { expect, test } from "bun:test"
import { peekCursor, takeCursor } from "../src/budget"
import { map, type Query } from "../src/map"
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const query: Query = { query: "target", intent: "callers", targetFile: "api.ts", format: "json", steps: 3 }

async function fixture(run: (root: string, names: string[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "carto-pages-"))
  const names = ["例🌱0.ts", "🌱first.ts", "cafe\u0301.ts", "नमस्ते.ts", "例.ts"]
  for (let i = 0; i < 6; i++) names.push(`caller${i}.ts`)
  try {
    await writeFile(join(root, "api.ts"), "export function target() {}")
    await Promise.all(names.map((name) => writeFile(join(root, name), "import {target} from './api'\ntarget()")))
    await run(root, names)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("a delayed duplicate resume preserves JSON and leaves the winning continuation usable", () =>
  fixture(async (root) => {
    const { cursor } = await readPage(root, 512)
    expect(cursor).toBeTruthy()
    const gate = Promise.withResolvers<void>()
    const delayed = map(root, { query: query.query, cursor }, () => gate.promise, AbortSignal.timeout(10000))
    const winner = await readPage(root, 512, cursor).finally(() => gate.resolve())
    expect(JSON.parse(await delayed)).toEqual({ stop: "invalid_cursor", hits: [], hint: "Restart without cursor" })
    expect(winner.cursor).toBeTruthy()
    expect((await readPage(root, 512, winner.cursor)).stop).toBe("steps")
  }))

test("cancelling during resume authorization leaves the cursor available", () =>
  fixture(async (root) => {
    const { cursor } = await readPage(root, 512)
    expect(cursor).toBeTruthy()
    const controller = new AbortController()
    const reason = new Error("cancelled during authorization")
    const pending = map(root, { ...query, cursor }, async () => controller.abort(reason), controller.signal)
    await expect(pending).rejects.toThrow(reason.message)
    expect((await readPage(root, 512, cursor)).stop).toBe("steps")
  }))

test("parallel independent searches refresh caller results after edits, deletion and recreation", () =>
  fixture(async (root) => {
    const file = join(root, "caller0.ts")
    async function search() {
      const input = { ...query, steps: 64, bytes: 2048, preset: "full" as const, checkStale: true }
      const page = JSON.parse(await map(root, input, async () => {}, AbortSignal.timeout(10000)))
      expect(page.stop).toBe("complete")
      return page.hits.some((hit: { file: string }) => hit.file === "caller0.ts")
    }
    const pair = () => Promise.all([search(), search()])
    expect(await pair()).toEqual([true, true])
    await writeFile(file, "import {target} from './api'\nvoid 0  ")
    expect(await pair()).toEqual([false, false])
    await rm(file)
    expect(await pair()).toEqual([false, false])
    await writeFile(file, "import {target} from './api'\ntarget()")
    expect(await pair()).toEqual([true, true])
  }))

async function readPage(root: string, bytes: number, cursor?: string) {
  const raw = await map(root, { ...query, bytes, cursor }, async () => {}, AbortSignal.timeout(10000))
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(bytes)
  return JSON.parse(raw)
}

for (const bytes of [384, 512, 768, 2048]) {
  test(`caller pagination covers each file once at ${bytes} bytes`, () =>
    fixture(async (root, names) => {
      const files: string[] = []
      let cursor: string | undefined
      for (let i = 0; i < 32; i++) {
        const page = await readPage(root, bytes, cursor)
        for (const hit of page.hits) files.push(hit.file)
        cursor = page.cursor
        if (!cursor) {
          expect(page.stop).toBe("complete")
          break
        }
      }
      expect(cursor).toBeUndefined()
      expect(files.sort()).toEqual(names.sort())
    }))
}

test("Unicode directories and definition paths work together in scoped caller searches", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-unicode-"))
  try {
    const scope = "🌱資料"
    const targetFile = `${scope}/例🌱.ts`
    const caller = `${scope}/नमस्ते.ts`
    const { mkdir } = await import("node:fs/promises")
    await mkdir(join(root, scope))
    await writeFile(join(root, targetFile), "export function target() {}")
    await writeFile(join(root, caller), "import {target} from './例🌱'\ntarget()")
    const input = { ...query, scope, targetFile, steps: 16 }
    const raw = await map(root, input, async () => {}, AbortSignal.timeout(10000))
    expect(JSON.parse(raw)).toMatchObject({ stop: "complete", hits: [{ file: caller, line: 2 }] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a question cursor requires the original question and resumes without repeating filters", () =>
  fixture(async (root) => {
    const question = "Who calls target?"
    const page = async (input: Query) => JSON.parse(await map(root, input, async () => {}, AbortSignal.timeout(10000)))
    const { cursor } = await page({ query: question, format: "json", steps: 3, bytes: 512 })
    expect(cursor).toBeTruthy()
    expect((await page({ query: "target", cursor })).stop).toBe("invalid_cursor")
    expect((await page({ query: question, cursor })).stop).toBe("steps")
  }))

for (const options of [{ intent: "understand" }, { strict: true }, { match: "exact" }] as const) {
  test(`literal question resumes without ${JSON.stringify(options)}`, () =>
    fixture(async (root) => {
      const query = "Who calls target?"
      const page = async (input: Query) =>
        JSON.parse(await map(root, input, async () => {}, AbortSignal.timeout(10000)))
      const first = await page({ query, ...options, steps: 2, format: "json" })
      expect(first.cursor).toBeTruthy()
      expect((await page({ query, cursor: first.cursor })).stop).toBe("steps")
    }))
}

test("inferred callers exclude similarly named functions unless prefix matching is requested", () =>
  fixture(async (root) => {
    await writeFile(
      join(root, "extra.ts"),
      "export function save(){}\nfunction saveAs(){}\nfunction saveAll(){}\nfunction invoke(){ saveAs(); saveAll() }",
    )
    const search = async (match?: Query["match"]) =>
      JSON.parse(
        await map(
          root,
          { query: "Who calls save?", scope: "extra.ts", format: "json", match },
          async () => {},
          AbortSignal.timeout(10000),
        ),
      )
    expect((await search()).hits).toEqual([])
    expect((await search("prefix")).hits).toHaveLength(2)
  }))

test("a multi-page path question finds both edges and excludes a lookalike", () =>
  fixture(async (root) => {
    await writeFile(
      join(root, "entry.ts"),
      "import {target} from './api'\nfunction middle(){target()}\nfunction run(){middle()}\nfunction runner(){target()}",
    )
    const query = "How does run reach target?"
    const search = async (input: Query) =>
      JSON.parse(await map(root, input, async () => {}, AbortSignal.timeout(10000)))
    let page = await search({ query, format: "json", steps: 3, bytes: 512, targetFile: "entry.ts", toFile: "api.ts" })
    expect(page.cursor).toBeTruthy()
    const hits = [...page.hits]
    for (let i = 0; page.cursor && i < 20; i++) {
      page = await search({ query, cursor: page.cursor })
      hits.push(...page.hits)
    }
    expect(page.stop).toBe("complete")
    expect(hits.map((h) => h.target).sort()).toEqual(["api.ts:target", "entry.ts:middle"])
  }))

test("a rename invalidates the previous directory snapshot", () =>
  fixture(async (root, names) => {
    const { cursor } = await readPage(root, 384)
    expect(cursor).toBeTruthy()
    await rename(join(root, names[0]), join(root, "renamed.ts"))
    expect((await readPage(root, 384, cursor)).stop).toBe("stale_cursor")
  }))

test("graph validation rechecks missing ignore files and preserves the last partial batch", () =>
  fixture(async (root) => {
    // Force more than one batch, then change the ignore rules during the scan.
    for (let i = 0; i < 10; i++) await writeFile(join(root, `extra${i}.ts`), "export const item = 1")
    const input = { ...query, steps: 64, bytes: 2048 }
    let changed = false
    const result = await map(
      root,
      input,
      async (action, path) => {
        if (!changed && action === "read" && path.endsWith("caller0.ts")) {
          await writeFile(join(root, ".cartoignore"), "caller0.ts\n")
          changed = true
        }
      },
      AbortSignal.timeout(10000),
    )
    expect(changed).toBe(true)
    expect(JSON.parse(result).stop).toBe("stale_cursor")
    const fresh = await map(root, input, async () => {}, AbortSignal.timeout(10000))
    expect(fresh).not.toContain("caller0.ts")
    expect(fresh).toContain("caller1.ts")
  }))

test("late permission denial and cancellation interrupt final graph validation", () =>
  fixture(async (root) => {
    for (const mode of ["deny", "cancel"]) {
      const controller = new AbortController()
      let scanned = false
      const request = map(
        root,
        { ...query, steps: 64 },
        async (action, path) => {
          if (!path.endsWith("caller5.ts")) return
          if (action === "read") scanned = true
          if (action === "glob" && scanned) {
            if (mode === "deny") throw Error("denied during recheck")
            controller.abort(Error("cancelled during recheck"))
          }
        },
        controller.signal,
      )
      await expect(request).rejects.toThrow(mode === "deny" ? "denied during recheck" : "cancelled during recheck")
      expect(scanned).toBe(true)
    }
  }))

test("checkStale detects a new caller even when the directory timestamps compare equal", () =>
  fixture(async (root) => {
    const input = { ...query, steps: 64, bytes: 384, checkStale: true }
    const run = async (cursor?: string) =>
      JSON.parse(await map(root, { ...input, cursor }, async () => {}, AbortSignal.timeout(10000)))
    const first = await run()
    expect(first.stop).toBe("output")
    const { realpath, stat } = await import("node:fs/promises")
    const base = await realpath(root)
    const saved = peekCursor(first.cursor)?.snapshots?.get(base)
    if (!saved) throw Error("Missing directory snapshot")
    await writeFile(join(root, "new.ts"), "import {target} from './api'\ntarget()")
    // Simulate a coarse filesystem clock independently of OS and test speed.
    const { mtimeMs, ctimeMs, size } = await stat(base)
    Object.assign(saved, { mtimeMs, ctimeMs, size })
    const second = await run(first.cursor)
    expect(second).toEqual({ stop: "stale_cursor", hits: [], hint: "Restart without cursor" })
    takeCursor(first.cursor)
  }))

for (const match of ["prefix", "fuzzy", "auto"] as const) {
  test(`a question preserves ${match} across query-only resumes and rejects filter changes`, () =>
    fixture(async (root, names) => {
      const query = "Who calls target?"
      const page = async (input: Query) =>
        JSON.parse(await map(root, input, async () => {}, AbortSignal.timeout(10000)))
      const first = await page({ query, format: "json", steps: 3, bytes: 512, match })
      expect(first.cursor).toBeTruthy()
      expect((await page({ query, cursor: first.cursor, match: "exact" })).stop).toBe("invalid_cursor")
      const files = []
      let current = first
      for (let i = 0; current.cursor && i < 32; i++) {
        current = await page({ query, cursor: current.cursor })
        files.push(...current.hits.map((h: { file: string }) => h.file))
      }
      expect(current.stop).toBe("complete")
      expect(files.sort()).toEqual(names.sort())
    }))
}
