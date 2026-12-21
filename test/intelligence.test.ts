import { afterEach, beforeEach, test, expect } from "bun:test"
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { map, type Query } from "../src/map"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-intelligence-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
async function put(name: string, content: string) {
  const file = join(root, name)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}
async function page(q: Partial<Query>) {
  const raw = await map(
    root,
    { query: "*", preset: "full", format: "json", ...q },
    async () => {},
    AbortSignal.timeout(10000),
    { session: "fixture", readOnly: true },
  )
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(q.bytes ?? 2048)
  return JSON.parse(raw)
}
async function fixture() {
  await put(
    "src/core/index.ts",
    `export interface Port { send(value:string):void }\nexport function dispatch(value:string){ const copy=value; return copy }\nexport function spare() {}`,
  )
  await put(
    "src/adapters/service.ts",
    `import {type Port, dispatch as deliver} from '../core'\nexport class Service implements Port { send(payload:string){deliver(payload)} }\nexport function relay(msg:string){ return deliver(msg) }`,
  )
  await put(
    "app.ts",
    `import {relay,Service} from './src/adapters/service'\nclass Local extends Service {}\nfunction main(input:string){const message=input; return relay(message)}`,
  )
}
test("shortest symbol path and forward call tree honor depth and destination", async () => {
  await fixture()
  const query = {
    intent: "path",
    query: "main",
    to: "dispatch",
    targetFile: "app.ts",
    toFile: "src/core/index.ts",
  } as const
  const p = await page(query)
  expect(p.hits.map((h: any) => h.target)).toEqual(["src/adapters/service.ts:relay", "src/core/index.ts:dispatch"])
  expect((await page({ ...query, depth: 1 })).stop).toBe("no_matches")
  expect((await page({ intent: "path", query: "main" })).stop).toBe("missing_destination")
  expect((await page({ intent: "call-tree", query: "main" })).hits.map((h: any) => h.hop)).toEqual([1, 2])
})
test("module reports separate files, boundaries, paths, consumers and unused exports", async () => {
  await fixture()
  await put("src/core/helpers.ts", "import './index'")
  expect((await page({ intent: "modules" })).hits).toHaveLength(3)
  expect(
    (await page({ intent: "diagram" })).hits.some((h: any) => h.detail === '"app.ts" -> "src/adapters/service.ts";'),
  ).toBe(true)
  expect((await page({ intent: "boundaries" })).hits).toHaveLength(2)
  expect(
    (await page({ intent: "module-path", query: "app.ts", match: "exact", to: "src/core/index.ts" })).hits,
  ).toHaveLength(2)
  expect((await page({ intent: "health", targetFile: "src/core/index.ts" })).hits[0].detail).toContain("consumers=2")
  expect((await page({ intent: "unused-exports" })).hits.map((h: any) => h.symbol)).toEqual(["spare"])
})
test("semantic queries link imported aliases, reads, writes and constructors", async () => {
  await fixture()
  await put("state.ts", "let value=1; value=2; const result=value")
  expect((await page({ intent: "definitions", query: "dispatch" })).hits).toHaveLength(1)
  const uses = await page({ intent: "usages", query: "dispatch", match: "exact", targetFile: "src/core/index.ts" })
  expect(uses.hits.filter((h: any) => h.kind === "calls")).toHaveLength(2)
  const state = await page({ intent: "usages", query: "value", targetFile: "state.ts" })
  expect(state.hits.map((h: any) => h.kind)).toEqual(["writes", "reads"])
  await put("factory.ts", "import {Service} from './src/adapters/service'\nnew Service()")
  expect((await page({ intent: "usages", query: "Service" })).hits.some((h: any) => h.kind === "constructs")).toBe(true)
})
test("type graph reaches transitive classes through type-only imports across pages", async () => {
  await fixture()
  const q = { intent: "implementations", query: "Port", match: "exact", steps: 2 } as const
  let result = await page(q)
  for (let i = 0; i < 6 && result.cursor; i++) result = await page({ ...q, cursor: result.cursor })
  expect(result.hits.map((h: any) => h.target)).toEqual(["src/adapters/service.ts:Service", "app.ts:Local"])
  const up = await page({ intent: "hierarchy", query: "Local" })
  expect(up.hits.map((h: any) => h.kind)).toEqual(["extends", "implements"])
})
test("value flow crosses assignment and parameter boundaries and is always heuristic", async () => {
  await fixture()
  const out = await page({ intent: "flow", query: "main", expression: "input", depth: 4 })
  expect(out.hits.map((h: any) => h.target.split(":").at(-1))).toEqual(["message", "msg", "value", "copy"])
  expect(out.hits.every((h: any) => h.conf === "H")).toBe(true)
})
test("diagnostics and strict matching identify skipped coverage", async () => {
  await put("api.ts", "export function getUser() {}\nexport function getOrder() {}")
  await put("other.txt", "ignored")
  const out = await page({ query: "get user", strict: true, explain: true })
  expect(out.hits.map((h: any) => h.symbol)).toEqual(["getUser"])
  expect(out.hits[0].score).toBeGreaterThan(0)
  expect(out.coverage.diagnostics.unsupported).toBe(1)
  expect(out.work.permissions).toBeGreaterThan(0)
  const git = await page({ intent: "changes", stats: true })
  expect(git.stop).toBe("partial")
  expect(git.coverage.diagnostics.git_unavailable).toBe(1)
})
test("diff-aware impact excludes callers of unchanged functions", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" })
  git("init", "-q")
  await put("api.ts", "export function one(){return 1}\nexport function two(){return 2}\n")
  await put("client.ts", "import {one,two} from './api'\none()\ntwo()")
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
  expect((await page({ intent: "history", query: "one", scope: "api.ts" })).hits).toHaveLength(1)
  expect((await page({ intent: "history", query: "one" })).stop).toBe("file_required")
  await put("api.ts", "export function one(){return 9}\nexport function two(){return 2}\n")
  const out = await page({ intent: "changed-impact", changedOnly: true })
  expect(out.hits.filter((h: any) => h.kind === "calls").map((h: any) => h.target)).toEqual(["api.ts:one"])
})

test("persistent facts are authorized, content keyed, bounded, and tolerate corruption", async () => {
  await put("entry.ts", "function target(){return 'sensitive body'}\ntarget()")
  const slots = new Map<string, string>()
  const indexStorage = {
    get: async (key: string) => slots.get(key),
    set: async (key: string, value: string) => slots.set(key, value),
  }
  const query = { intent: "callers", query: "target", format: "json", stats: true, preset: "full" } as const
  const go = async (session: string, deny = false) =>
    JSON.parse(
      await map(
        root,
        query,
        async (action) => {
          if (deny && action === "read") throw Error("denied")
        },
        AbortSignal.timeout(5000),
        { session, indexStorage, readOnly: true },
      ),
    )
  expect((await go("a")).hits).toHaveLength(1)
  expect(slots.size).toBe(1)
  expect([...slots.values()].join()).not.toContain("sensitive body")
  expect((await go("b")).coverage.diagnostics.index_hits).toBe(1)
  await expect(go("c", true)).rejects.toThrow("denied")
  for (const key of slots.keys()) slots.set(key, "{bad")
  expect((await go("d")).hits).toHaveLength(1)
  await put("entry.ts", "function target(){}")
  expect((await go("e")).hits).toHaveLength(0)
})

test("parallel sessions and warm edits preserve call identity and isolation", async () => {
  await fixture()
  const batches = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      map(
        root,
        { intent: "path", query: "main", to: "dispatch", preset: "full" },
        async () => {},
        AbortSignal.timeout(10000),
        { session: String(i) },
      ),
    ),
  )
  expect(new Set(batches).size).toBe(1)
  expect(batches[0]).toContain("relay calls src/core/index.ts:dispatch")
  const before = await page({ query: "dispatch", intent: "callers" })
  await put("other.ts", "import {dispatch} from './src/core'\ndispatch('a')")
  expect((await page({ query: "dispatch", intent: "callers", since: before.stamp })).stale).toContain("other.ts")
})

test("component scripts retain coordinates; lightweight languages expose declarations", async () => {
  for (const ext of ["vue", "svelte"]) {
    await put(
      `view.${ext}`,
      `<template>function fake() {}</template>\n<script lang="ts">\nexport function renderItem(){}\n</script>`,
    )
    expect((await page({ scope: `view.${ext}`, query: "renderItem" })).hits[0].line).toBe(3)
    expect((await page({ scope: `view.${ext}`, query: "fake" })).hits).toHaveLength(0)
  }
  for (const [ext, source] of [
    ["dart", "void renderItem() {}"],
    ["lua", "function renderItem()"],
    ["ex", "def renderItem() do"],
    ["scala", "def renderItem() = 0"],
  ]) {
    await put(`a.${ext}`, source)
    expect((await page({ scope: `a.${ext}`, query: "renderItem" })).hits[0].symbol).toBe("renderItem")
  }
})

test("directory batches resume beyond 2048 entries and preserve ignore rules", async () => {
  for (let n = 0; n < 2070; n += 30) await Promise.all(Array.from({ length: 30 }, (_, j) => put(`a${n + j}.py`, "")))
  await put(".cartoignore", "a2.py\n")
  const q = { intent: "understand", query: "*", include: ["a2.py", "a2069.py"], zoom: 0, steps: 1 } as const
  let result = await page({ ...q, include: [...q.include] })
  const files = result.hits.map((h: any) => h.file)
  expect(result.cursor).toBeTruthy()
  for (let i = 0; result.cursor && i < 4; i++) {
    result = await page({ cursor: result.cursor })
    files.push(...result.hits.map((h: any) => h.file))
  }
  expect(files).toEqual(["a2069.py"])
  expect(result.cursor).toBeUndefined()
}, 30000)

test("an edit during traversal cannot produce a mixed-version call graph", async () => {
  await put("a.ts", "export function ping(){}")
  await put("b.ts", "import {ping} from './a'\nping()")
  let edited = false
  const out = await map(
    root,
    { query: "ping", intent: "callers", preset: "full" },
    async (action, path) => {
      if (!edited && action === "read" && path.endsWith("b.ts")) {
        edited = true
        await put("a.ts", "export function pongAfterEdit(){}")
      }
    },
    AbortSignal.timeout(10000),
  )
  expect(edited).toBe(true)
  expect(out).toBe("STOP stale_cursor\nHINT Restart without cursor")
})

test("concept lookup uses documentation and synonyms without revealing source comments", async () => {
  await put("a.ts", "// invoices: private comment\nfunction settle() {}\nfunction loginThrottle() {}")
  const search = await page({ intent: "concept", query: "authentication limit" })
  expect(search.hits[0].symbol).toBe("loginThrottle")
  const docs = await page({ intent: "concept", query: "invoices" })
  expect(docs.hits[0].symbol).toBe("settle")
  expect(JSON.stringify(docs)).not.toContain("private comment")
})

test("imported class methods remain heuristic and ignore unrelated receivers", async () => {
  await put("api.ts", "export class Store { save() {} }")
  await put("client.ts", "import {Store as Cache} from './api'\nconst db=new Cache()\ndb.save()\nother.save()")
  const result = await page({ intent: "callers", query: "Store.save", match: "exact", targetFile: "api.ts" })
  expect(result.hits).toHaveLength(1)
  expect(result.hits[0]).toMatchObject({ line: 3, conf: "H", target: "api.ts:Store.save" })
})

test("every public intent respects minimum and maximum response sizes", async () => {
  await fixture()
  const { validIntents } = await import("../src/map")
  for (const intent of validIntents) {
    for (const bytes of [128, 2048]) {
      const result = await page({
        intent,
        bytes,
        scope: intent === "history" ? "app.ts" : undefined,
        cochange: false,
        stats: true,
        explain: true,
        to: "dispatch",
        toFile: "src/core/index.ts",
      })
      expect(result.hits).toBeArray()
      expect(result.stop).toBeString()
    }
  }
}, 30000)

test("ambiguous barrel exports and shadowed aliases cannot become resolved edges", async () => {
  await put("one.ts", "export function ping(){}")
  await put("two.ts", "export function ping(){}")
  await put("both.ts", "export * from './one'\nexport * from './two'")
  await put("app.ts", "import {ping} from './both'\nping()")
  const result = await page({ intent: "callers", query: "ping" })
  expect(result.hits[0].conf).toBe("H")
  await put("alias.ts", "function other(){function hidden(){}}\nfunction hidden(){}\nexport {hidden as visible}")
  expect((await page({ intent: "exports", scope: "alias.ts" })).hits).toHaveLength(1)
})

test("long rows terminate at maximum budget and tiny pages support larger retries", async () => {
  const name = "a".repeat(3500)
  await put("long.ts", `export function ${name}(){}`)
  const first = await page({ intent: "exports", bytes: 128 })
  expect(first.cursor).toBeTruthy()
  const retry = await page({ cursor: first.cursor, bytes: 2048 })
  expect(retry.cursor).toBeUndefined()
  expect(retry.stop).toBe("partial")
  expect(retry.hits[0].detail).toContain("clipped")
})
