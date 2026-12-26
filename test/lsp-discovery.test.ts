import { beforeEach, afterEach, test, expect } from "bun:test"
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { map, type Query } from "../src/map"

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "carto-lsp-")))
  await writeFile(join(root, "api.ts"), "export function send() {}\nexport function save() {}")
  await writeFile(join(root, "main.ts"), "import {send} from './api'\nsend()")
  await writeFile(join(root, "other.ts"), "/*🌱*/ port.send()\nconst save = port.send")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const location = (file: string, line: number, character: number) => ({
  uri: pathToFileURL(join(root, file)).href,
  range: { start: { line, character }, end: { line, character: character + 4 } },
})
const target = () => location("api.ts", 0, 16)
const site = () => location("other.ts", 0, 12)
const provider = () => ({ definition: target, references: () => [site(), site(), target(), location("main.ts", 1, 0)] })
async function run(
  lsp: object,
  query: Partial<Query> = {},
  signal = new AbortController().signal,
  authorize: (action: string, path: string) => Promise<void> = async () => {},
) {
  const raw = await map(
    root,
    { query: "send", targetFile: "api.ts", intent: "references", lsp: true, format: "json", bytes: 2048, ...query },
    authorize,
    signal,
    { hostContext: { lsp } },
  )
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(query.bytes ?? 2048)
  return JSON.parse(raw)
}
const extra = (r: any) => r.hits.filter((h: any) => h.detail.includes("lsp "))
test("reference discovery is opt-in, validates UTF-16 positions, deduplicates static and provider rows and never implies a caller", async () => {
  let requests = 0
  const lsp = {
    ...provider(),
    references: (q: any) => {
      requests++
      expect(q.position).toEqual({ line: 0, character: 16 })
      return provider().references()
    },
  }
  expect(extra(await run(lsp, { lsp: false }))).toHaveLength(0)
  expect(extra(await run(lsp, { intent: "callers" }))).toHaveLength(0)
  expect(requests).toBe(0)
  const result = await run(lsp)
  expect(requests).toBe(1)
  expect(extra(result)).toMatchObject([
    { file: "other.ts", line: 1, col: 13, kind: "references", target: "api.ts:send", conf: "R" },
  ])
  expect(result.hits.filter((h: any) => h.file === "main.ts" && h.line === 2)).toHaveLength(1)
})
test("only incoming call sites linked to the exact prepared symbol become calls", async () => {
  const item = { name: "send", uri: target().uri, selectionRange: target().range }
  const lsp = {
    definition: target,
    prepareCallHierarchy: () => [item],
    incomingCalls: (q: any) =>
      q.item === item ? [{ from: { uri: site().uri }, fromRanges: [site().range, site().range] }] : [],
  }
  expect(extra(await run(lsp, { intent: "callers" }))).toMatchObject([{ file: "other.ts", kind: "calls", col: 13 }])
  item.selectionRange = location("api.ts", 1, 16).range
  expect(extra(await run(lsp, { intent: "callers" }))).toEqual([])
})
test("rejects wrong identities, ambiguous definitions, invalid locations, filtered paths and denied reads", async () => {
  const bad = location("api.ts", 1, 16)
  for (const definition of [() => bad, () => [target(), bad], () => location("api.ts", 0, 15)])
    expect(extra(await run({ ...provider(), definition }))).toEqual([])
  const references = () => [
    location("other.ts", -1, 12),
    location("other.ts", 9, 12),
    location("other.ts", 0, 11),
    location("other.ts", 0, 12.5),
    location("../outside.ts", 0, 0),
    { uri: "https://example.org", range: site().range },
  ]
  expect(extra(await run({ definition: target, references }))).toEqual([])
  expect(extra(await run(provider(), { exclude: ["other.ts"] }))).toEqual([])
  let reads = 0
  const out = await run(provider(), {}, undefined, async (action, path) => {
    if (action === "read" && path.endsWith("other.ts") && ++reads > 1) throw Error("denied")
  })
  expect(reads).toBe(2)
  expect(extra(out)).toEqual([])
})
test("preserves static hits on absent, failing or timed out provider and propagates cancellation", async () => {
  const staticHits = (await run({})).hits
  expect(staticHits.length).toBeGreaterThan(0)
  expect(
    (
      await run({
        ...provider(),
        references: () => {
          throw Error("offline")
        },
      })
    ).hits,
  ).toEqual(staticHits)
  let seen: AbortSignal | undefined
  const references = (q: any) => {
    seen = q.signal
    return new Promise(() => {})
  }
  expect((await run({ definition: target, references })).hits).toEqual(staticHits)
  expect(seen?.aborted).toBe(true)
  const controller = new AbortController()
  await expect(
    run(
      {
        definition: target,
        references: (q: any) => {
          controller.abort()
          return references(q)
        },
      },
      {},
      controller.signal,
    ),
  ).rejects.toThrow()
})
