import { expect, test } from "bun:test"
import { mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

const config = (name: string) => JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@entry": [name] } } })
const original = "export function save() {}"
const replacement = "export function lose() {}"
const cases = ["dependency", "rename", "delete", "barrel", "config", "preserved mtime"]

for (const mutation of cases) {
  test(`warm graph matches fresh scan after ${mutation}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "carto-mutation-"))
    const put = (name: string, text: string) => writeFile(join(root, name), text)
    const file = join(root, "dep.ts")
    const fixed = new Date("2020-01-01T00:00:00Z")
    const query = {
      query: "save",
      intent: "callers",
      targetFile: "dep.ts",
      match: "exact",
      format: "json",
      preset: "full",
    } as const
    const run = async (session: string, extra: Partial<Query> = {}) =>
      JSON.parse(
        await map(root, { ...query, ...extra }, async () => {}, AbortSignal.timeout(10000), {
          session,
          readOnly: true,
        }),
      )
    try {
      await put("dep.ts", original)
      await utimes(file, fixed, fixed)
      await put("alt.ts", original)
      await put("barrel.ts", "export {save} from './dep'")
      await put("tsconfig.json", config("barrel.ts"))
      await put("use.ts", `import {save} from '@entry'\n${"save()\n".repeat(5)}`)
      const before = await run("warm")
      expect(before.hits).toHaveLength(5)
      expect(before.stamp).toBeTruthy()
      const paged = { bytes: 448, checkStale: true }
      const page = await run("warm", paged)
      expect(page.cursor).toBeTruthy()
      switch (mutation) {
        case "rename":
          await rename(file, join(root, "moved.ts"))
          break
        case "delete":
          await rm(file)
          break
        case "barrel":
          await put("barrel.ts", "export {save} from './alt'")
          break
        case "config":
          await put("tsconfig.json", config("alt.ts"))
          break
        case "preserved mtime": {
          const prior = await stat(file)
          await put("dep.ts", replacement)
          await utimes(file, fixed, fixed)
          const next = await stat(file)
          expect([next.size, next.mtimeMs]).toEqual([prior.size, prior.mtimeMs])
          break
        }
        default:
          await put("dep.ts", "export function removed() {}")
      }
      const warm = await run("warm")
      const fresh = await run("fresh")
      expect(warm.hits).toEqual(fresh.hits)
      expect(warm.stop).toBe(fresh.stop)
      expect(fresh.hits).toHaveLength(0)
      const checked = await run("warm", { since: before.stamp, checkStale: true })
      expect(checked.hits).toEqual(fresh.hits)
      if (mutation !== "config") expect(checked.stale).toContain(mutation === "barrel" ? "barrel.ts" : "dep.ts")
      const resumed = await run("warm", { ...paged, cursor: page.cursor })
      expect(resumed.stop).toBe("stale_cursor")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
