import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map } from "../src/map"

async function callers(modules: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "carto-barrels-"))
  try {
    const files = {
      "api.ts": "export function target() {}",
      "other.ts": "export function target() {}",
      "main.ts": "import {target} from './entry'\nexport function run() { target() }",
      ...modules,
    }
    await Promise.all(Object.entries(files).map(([name, body]) => writeFile(join(root, name), body)))
    const raw = await map(
      root,
      { query: "target", intent: "callers", match: "exact", format: "json", preset: "full" },
      async () => {},
      AbortSignal.timeout(10000),
    )
    const page = JSON.parse(raw)
    expect(["complete", "no_matches"]).toContain(page.stop)
    return page.hits.filter((hit: { conf: string }) => hit.conf === "R")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("nested star conflicts stay ambiguous through a second barrel", async () => {
  const hits = await callers({
    "entry.ts": "export * from './nested'; export * from './api'",
    "nested.ts": "export * from './api'; export * from './other'",
  })
  expect(hits).toEqual([])
})

test("an explicit alias wins over a conflicting star through a circular path mapping", async () => {
  const hits = await callers({
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@core/*": ["./*"] } } }),
    "entry.ts": "export * from './other'; export { renamed as target } from '@core/link'",
    "link.ts": "export * from './entry'; export {target as renamed} from './api'",
  })
  expect(hits).toMatchObject([{ file: "main.ts", line: 2, target: "api.ts:target" }])
})

test("a cyclic diamond reaching the same declaration yields one caller", async () => {
  const hits = await callers({
    "entry.ts": "export * from './left'; export * from './right'",
    "left.ts": "export * from './entry'; export * from './api'",
    "right.ts": "export * from './api'",
  })
  expect(hits).toMatchObject([{ file: "main.ts", line: 2, target: "api.ts:target" }])
})

test("long chains do not lose a unique binding after 24 modules", async () => {
  const modules: Record<string, string> = { "entry.ts": "export * from './link0'" }
  for (let i = 0; i < 28; i++) modules[`link${i}.ts`] = `export * from './${i === 27 ? "api" : `link${i + 1}`}'`
  expect(await callers(modules)).toMatchObject([{ file: "main.ts", line: 2, target: "api.ts:target" }])
})

test("exporting a namespace does not expose a same-named callable", async () => {
  expect(await callers({ "entry.ts": "export * as target from './api'" })).toEqual([])
})
