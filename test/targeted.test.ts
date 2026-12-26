import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-target-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const put = (path: string, text: string) => writeFile(join(root, path), text)
async function run(input: Partial<Query> = {}) {
  const text = await map(root, { query: "loadCartoConfig", ...input }, async () => {}, AbortSignal.timeout(10000))
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(input.bytes ?? 2048)
  expect(text).not.toContain("�")
  return text
}

test("default discovery finds middle declarations beyond the head; explicit windows and stale checks remain independent", async () => {
  const prefix = "// 界\r\n".repeat(6000)
  const write = (name: string) => put("map.ts", prefix + `export function ${name}() {}\r\n` + prefix)
  await write("loadCartoConfig")
  const opts = { scope: "map.ts", peek: 1, bytes: 512 }
  for (const sample of [{ sample: "head" as const }, { offset: 0 }, { sample: "tail" as const }]) {
    const raw = await run({ ...opts, ...sample })
    expect(raw).toContain("truncated >32KB")
    expect(raw).not.toContain("function loadCartoConfig")
    expect(raw).not.toContain("NEXT")
    expect(await run(opts)).toContain("6001| export function loadCartoConfig")
  }
  expect(await run({ ...opts, offset: Buffer.byteLength(prefix) })).toContain("6001| export function loadCartoConfig")
  const before = JSON.parse(await run({ ...opts, format: "json" }))
  expect(before.hits[0].line).toBe(6001)
  await write("saveCartoConfig")
  const after = JSON.parse(await run({ ...opts, checkStale: true, since: before.stamp, format: "json" }))
  expect(after.hits).toEqual([])
  expect(after.stale).toEqual(["map.ts"])
})

test("queue favors a matching module without losing filtered, unrelated or supporting paths on resume", async () => {
  await mkdir(join(root, "src"))
  const names = ["a", "b", "index", "config", "config.test", "z"]
  for (const name of names) await put(`src/${name}.ts`, "export function loadCartoConfig() {}")
  const files: string[] = []
  let page = JSON.parse(await run({ match: "exact", exclude: ["src/b.ts"], steps: 3, format: "json", bytes: 512 }))
  expect(page.hits[0].file).toBe("src/config.ts")
  expect(page.hint).toContain("same query and cursor")
  for (let i = 0; i < 10; i++) {
    for (const h of page.hits) files.push(h.file)
    if (!page.cursor) break
    page = JSON.parse(await run({ cursor: page.cursor, steps: 1 }))
  }
  expect(page.cursor).toBeUndefined()
  expect(files.sort()).toEqual(
    names
      .filter((s) => s !== "b")
      .map((s) => `src/${s}.ts`)
      .sort(),
  )
})

test("bounded widening does not repeat a declaration and reports where to continue", async () => {
  const padding = "// comment\n".repeat(14000)
  await put("map.ts", `export function loadCartoConfig() {}\n${padding}export function loadCartoConfigTail() {}`)
  const first = JSON.parse(await run({ format: "json", bytes: 768 }))
  expect(first.stop).toBe("partial")
  expect(first.hint).toContain("1 MiB")
  expect(first.hits[0].symbol).toBe("loadCartoConfig")
  const second = JSON.parse(await run({ cursor: first.cursor }))
  expect(second.hits.map((h: { symbol: string }) => h.symbol)).toEqual(["loadCartoConfigTail"])
  expect(second.hits[0].line).toBe(14002)
})

for (const count of [0, 1, 2]) {
  test(`head sample counts only definition files for ambiguity (${count} matching)`, async () => {
    const clipped = "// unrelated\n".repeat(3000)
    await put("large.ts", clipped)
    if (!count) await put("other.ts", clipped)
    for (let i = 0; i < count; i++) await put(`config${i}.ts`, "export function loadCartoConfig() {}")
    const page = JSON.parse(await run({ query: "Where is loadCartoConfig defined?", sample: "head", format: "json" }))
    expect(page.stop).toBe("partial")
    expect(page.hits.filter((h: { kind?: string }) => h.kind === "definition")).toHaveLength(count)
    expect(page.hits.filter((h: { detail: string }) => h.detail === "truncated >32KB")).toHaveLength(count ? 1 : 2)
    expect(page.hint).toContain(
      count > 1 ? "Multiple definitions; set targetFile (e.g. config" : "Remove sample and offset",
    )
  })
}

test("definition typos stay suggestions, including transposition and substitution, with exact filters", async () => {
  await put("config.ts", "export function loadCartoConfig() {}")
  for (const term of ["loadCartoConfg", "loadCartoConfug", "loadCartoConifg", "loadCartoConfiig"]) {
    const query = `Where is ${term} defined?`
    const page = JSON.parse(await run({ query, format: "json" }))
    expect(page.hits).toEqual([])
    expect(page.suggestions).toEqual([{ symbol: "loadCartoConfig", file: "config.ts", line: 1 }])
    expect(await run({ query, kind: ["class"] })).not.toContain("loadCartoConfig")
    expect(await run({ query, match: "exact" })).not.toContain("loadCartoConfig")
    expect(await run({ query, bytes: 128 })).toContain("HINT Try loadCartoConfig")
  }
})

test("context prefers signatures, enclosing functions and statements within the peek limit", async () => {
  await put(
    "config.ts",
    "const unrelated = 0\nexport function loadCartoConfig(\n  key: string,\n): string {\n  const temp = 1\n  return key\n}",
  )
  await put(
    "use.ts",
    "import { loadCartoConfig } from './config'\nexport function runner() {\n  const x = 1\n  const y = 2\n  return loadCartoConfig('界')\n}",
  )
  const query = "Where is loadCartoConfig defined?"
  const out = await run({ query, peek: 4 })
  expect(out).toContain("key: string,")
  expect(out).toContain("return key")
  expect(out).not.toContain("unrelated")
  const caller = "Who calls loadCartoConfig?"
  const call = await run({ query: caller, peek: 2 })
  expect(call).toContain("2| export function runner()")
  expect(call).toContain("5|   return loadCartoConfig")
  expect(call.match(/^  \d+\|/gm)).toHaveLength(2)
  expect(await run({ query: caller, peek: 1 })).not.toContain("2| ")
  expect(await run({ query, peek: 0 })).not.toContain("| ")
  expect(await run({ query, format: "pointer", peek: 5 })).not.toContain("| ")
  await put("another.ts", "export function loadCartoConfig() {}")
  expect(JSON.parse(await run({ query, format: "json" })).hint).toContain("targetFile")
})

test("bare names offer filtered typo hints without returning evidence or overriding explicit matches", async () => {
  await put("service.ts", "export function createInvoice() {\n  return 123\n}")
  const query = "createInvoce"
  for (const format of ["default", "json"] as const) {
    const raw = await run({ query, format })
    expect(raw).toContain("Try createInvoice")
    if (format === "json") expect(JSON.parse(raw).hits).toEqual([])
    else expect(raw).toContain("STOP no_matches")
  }
  expect(await run({ query, match: "exact" })).not.toContain("createInvoice")
  expect(await run({ query, strict: true })).not.toContain("createInvoice")
  expect(await run({ query, kind: ["class"] })).not.toContain("createInvoice")
  expect(await run({ query, exclude: ["service.ts"] })).not.toContain("createInvoice")
  expect(await run({ query: "createInvoice" })).toContain("2|   return 123")
  expect(await run({ query: "createInvoice", peek: 0 })).not.toContain("return 123")
})

test("diversifies numbered file families within a fixed page and still covers every sibling once", async () => {
  for (let i = 0; i < 8; i++) await put(`batch${i}.ts`, "export function recordSale() {}")
  await put("worker.ts", "export function recordSale() {}")
  const files: string[] = []
  let page = JSON.parse(await run({ query: "recordSale", steps: 3, format: "json", bytes: 768 }))
  expect(page.traversal).toEqual({ used: 3, steps: 3 })
  expect(page.hits.map((h: { file: string }) => h.file)).toContain("worker.ts")
  for (let i = 0; i < 10; i++) {
    for (const hit of page.hits) files.push(hit.file)
    if (!page.cursor) break
    page = JSON.parse(await run({ query: "recordSale", cursor: page.cursor }))
  }
  expect(files.length).toBe(9)
  expect(new Set(files).size).toBe(9)
})
