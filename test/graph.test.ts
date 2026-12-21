import { beforeEach, afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { execFileSync } from "node:child_process"
import { map, type Query } from "../src/map"
import { sessionFileCache } from "../src/cache"

let root: string
const put = async (file: string, text: string) => {
  const path = join(root, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}
const run = (options: Partial<Query> = {}) =>
  map(root, { query: "fetchItem", ...options }, async () => {}, AbortSignal.timeout(10000))
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-graph-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function fixture() {
  await put("api.ts", "export function fetchItem() {}\nfunction orphan() {}")
  await put("client.ts", "import { fetchItem as getItem } from './api'\nexport function load() { return getItem() }")
  await put("other.ts", "other.fetchItem()")
  await put("index.ts", "export { load as start } from './client'")
  await put("test/service.test.ts", "import { start } from '../index'\nstart()")
}

test("reverse calls follow a local alias and exclude unrelated members", async () => {
  await fixture()
  const out = await run({ intent: "dependents", zoom: 2 })
  expect(out).toContain("client.ts:2 calls? fetchItem as getItem")
  expect(out).not.toContain("other.ts")
  expect(await run({ intent: "callers" })).toContain("load calls api.ts:fetchItem")
  expect(await run({ intent: "callees", query: "load" })).toContain("load calls api.ts:fetchItem")
})

test("multi-hop paths link renamed re-exports to tests and respect depth", async () => {
  await fixture()
  const result = await run({ intent: "trace", depth: 2 })
  expect(result).toContain("hop=1 load calls api.ts:fetchItem")
  expect(result).toContain("hop=2 <module> tests client.ts:load")
  expect(await run({ intent: "trace", depth: 1 })).not.toContain("hop=2")
  const tests = await run({ intent: "tests" })
  expect(tests).toContain("test/service.test.ts:2")
  expect(tests).not.toContain("hop=1")
})

test("graph traversal joins step pages and detects content edits", async () => {
  await fixture()
  let cursor: string | undefined
  let result = ""
  for (let i = 0; i < 10; i++) {
    result = await run({ intent: "trace", steps: 2, cursor })
    cursor = /NEXT cursor=(\w+)/.exec(result)?.[1]
    if (!cursor) break
  }
  expect(result).toContain("hop=2")
  const warm = await run({ intent: "trace", stats: true })
  expect(warm).toContain("reused=5")
  await put("client.ts", "export function load() { return null }")
  const edited = await run({ intent: "trace", stats: true })
  expect(edited).toContain("reused=4")
  expect(edited).not.toContain("hop=1")
})

test("persistent declarations and text and JSON pages retain all 120 results", async () => {
  await put(".carto.json", '{"cache":{"enabled":true,"persistent":true}}')
  await put("many.ts", Array.from({ length: 120 }, (_, i) => `export function demo${i}() {}`).join("\n"))
  for (let i = 0; i < 2; i++) {
    expect(await run({ query: "demo119", match: "exact" })).toContain("many.ts:120 function demo119")
    sessionFileCache.clear()
  }
  for (const format of ["default", "json"] as const) {
    let cursor: string | undefined
    const names: string[] = []
    for (let page = 0; page < 60; page++) {
      const out = await run({ query: "demo", bytes: 768, cursor, format })
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(768)
      if (format === "json") {
        const data = JSON.parse(out)
        names.push(...data.hits.map((h: { symbol: string }) => h.symbol))
        cursor = data.cursor
      } else {
        names.push(...[...out.matchAll(/function (demo\d+)/g)].map((m) => m[1]))
        cursor = /NEXT cursor=(\w+)/.exec(out)?.[1]
      }
      if (!cursor) break
    }
    expect(new Set(names).size).toBe(120)
    expect(names.length).toBe(120)
  }
})

test("large UTF-8 files retain global coordinates in tail, offset, peek, and full scans", async () => {
  const prefix = "// 界 abcdef\r\n".repeat(16000)
  await put("big.ts", prefix + "export function fetchItem() {}")
  for (const query of [
    { sample: "tail" as const },
    { offset: Buffer.byteLength(prefix) },
    { preset: "full" as const },
  ]) {
    const text = await run({ ...query, peek: 1 })
    expect(text).toContain("big.ts:16001 function fetchItem")
    expect(text).toContain("16001| export function fetchItem")
  }
})

test("JSON stays parseable and within budget, including failures and small pages", async () => {
  await fixture()
  for (const bytes of [128, 256, 512, 2048]) {
    const out = await run({ intent: "trace", stats: true, bytes, format: "json" })
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(bytes)
    const data = JSON.parse(out)
    if (bytes >= 512) expect(data.hits[0].target).toBe("api.ts:fetchItem")
    else expect(data.cursor).toBeTruthy()
  }
  expect(JSON.parse(await run({ format: "json", scope: "../bad" })).stop).toBe("invalid_scope")
})

test("nested aliases, package exports and namespace calls resolve together", async () => {
  await put("package.json", '{"workspaces":["packages/*"]}')
  await put("packages/shared/package.json", '{"name":"@org/shared","exports":{".":{"import":"./src/index.js"}}}')
  await put("packages/shared/src/index.ts", "export function fetchItem() {}")
  await put("packages/app/tsconfig.json", '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}')
  await put(
    "packages/app/src/client.ts",
    "import * as api from '@org/shared'\nexport function load() { api.fetchItem() }",
  )
  await put("packages/app/entry.ts", "import { load } from '@app/client'\nload()")
  const out = await run({ intent: "trace" })
  expect(out).toContain("load calls packages/shared/src/index.ts:fetchItem")
  expect(out).toContain("hop=2 <module> calls packages/app/src/client.ts:load")
})

test("module cycles and unused candidates exclude referenced callbacks", async () => {
  await fixture()
  await put("a.ts", "import './b'\nfunction callback() {}\nregister(callback)")
  await put("b.ts", "import './a'")
  expect(await run({ intent: "cycles", query: "*" })).toContain("cycle a.ts -> b.ts -> a.ts")
  const out = await run({ intent: "unused", query: "*" })
  expect(out).toContain("unused? orphan")
  expect(out).not.toContain("callback")
})

test("large-file continuation widens only clipped files and retains absolute coordinates", async () => {
  await put("big.ts", "// abcdef\n".repeat(16000) + "export function fetchItem() {}")
  const first = await run({ scope: "big.ts" })
  const cursor = /NEXT cursor=(\w+)/.exec(first)?.[1]
  expect(cursor).toBeTruthy()
  expect(await run({ cursor })).toContain("big.ts:16001 function fetchItem")
  expect(await run({ cursor })).toBe("STOP invalid_cursor\nHINT Restart without cursor")
})

test("Python aliases and test file conventions link across files", async () => {
  await put("service.py", "def fetchItem():\n    return 42")
  await put("test_service.py", "from service import fetchItem as get_item\ndef test_load():\n    get_item()")
  expect(await run({ intent: "tests" })).toContain("R test_service.py:3 hop=1 test_load tests service.py:fetchItem")
})

test("permission denials block workspace metadata and cached page reads", async () => {
  await put("package.json", '{"workspaces":["packages/*"]}')
  await put("entry.ts", "import { thing } from 'lib'\nthing()")
  const deny = async (action: string, file: string) => {
    if (action === "read" && file.endsWith("package.json")) throw new Error("denied")
  }
  await expect(map(root, { query: "thing", intent: "trace" }, deny, AbortSignal.timeout(5000))).rejects.toThrow(
    "denied",
  )
  await put("many.ts", Array.from({ length: 20 }, (_, i) => `export function fetchItem${i}() {}`).join("\n"))
  const cursor = /NEXT cursor=(\w+)/.exec(await run({ scope: "many.ts" }))?.[1]
  expect(cursor).toBeTruthy()
  await expect(
    map(
      root,
      { query: "fetchItem", cursor },
      async (action) => {
        if (action === "read") throw new Error("denied")
      },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow("denied")
})

test("changed impact includes consumers and transitive test callers", async () => {
  await fixture()
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" })
  git("init", "-q")
  git("add", ".")
  git(
    "-c",
    "user.name=Carto",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  )
  await put("api.ts", "export function fetchItem() { return 1 }")
  const out = await run({ intent: "changed-impact", query: "*" })
  expect(out).toContain("api.ts:1 changed")
  expect(out).toContain("client.ts:1 consumes api.ts")
  expect(out).toContain("test/service.test.ts:2 hop=2")
})
