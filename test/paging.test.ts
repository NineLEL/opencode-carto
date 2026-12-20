import { expect, test } from "bun:test"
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

test("a rename invalidates the previous directory snapshot", () =>
  fixture(async (root, names) => {
    const { cursor } = await readPage(root, 384)
    expect(cursor).toBeTruthy()
    await rename(join(root, names[0]), join(root, "renamed.ts"))
    expect((await readPage(root, 384, cursor)).stop).toBe("stale_cursor")
  }))
