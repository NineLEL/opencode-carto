import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile, stat } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { map, type Query } from "../src/map"
import { probeLspBridge } from "../src/lsp"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-audit-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
async function put(file: string, content: string) {
  await mkdir(dirname(join(root, file)), { recursive: true })
  await writeFile(join(root, file), content)
}
const run = (input: Partial<Query>, session = "one") =>
  map(root, { query: "target", preset: "full", ...input }, async () => {}, AbortSignal.timeout(15000), {
    session,
    readOnly: true,
  })
const data = async (input: Partial<Query>) => JSON.parse(await run({ ...input, format: "json" }))
const cursorOf = (s: string) => /NEXT cursor=(\w+)/.exec(s)?.[1]

test("specialized searches never fall through to generic index declarations, paths or calls", async () => {
  await put(
    "test/index.test.ts",
    `type Editor = string\nfunction fixture() {}\nfixture()\nconst source = "app.post('/fake', fixture)"`,
  )
  for (const intent of [
    "routes",
    "config",
    "error",
    "dependencies",
    "dependents",
    "exports",
    "related",
    "impact",
    "callers",
  ] as const) {
    for (const zoom of [0, 1, 2] as const) {
      const page = await data({ intent, zoom, scope: "test", query: "Editor", cochange: false })
      expect(page.hits).toEqual([])
      expect(page.stop).toBe("no_matches")
    }
  }
  for (const intent of ["routes", "architecture", "config", "error"] as const) {
    expect(await run({ intent, scope: "test", query: "*" })).toContain("STOP no_matches")
  }
})

test("routes match real multiline registrations and hooks across pages, excluding strings and false Next paths", async () => {
  await put("app/homepage.tsx", "export function Home() {}")
  await put("app/blog/page.tsx", "export default function Page() {}")
  await put(
    "index.ts",
    [
      `import { helper } from './other'`,
      `const fixture = "app.get('/ignored')"; app.post(`,
      `  '/real', helper); router.get('/other', helper)`,
      `const useItems=()=>helper()`,
      `const unrelated=1`,
    ].join("\n"),
  )
  await put("server.py", `@app.get('/py')\ndef handler(): pass`)
  for (const zoom of [0, 1, 2] as const) {
    const labels: string[] = []
    let cursor: string | undefined
    for (let n = 0; n < 12; n++) {
      const page = await data({ intent: "routes", query: "*", zoom, bytes: 320, steps: 2, cursor })
      labels.push(...page.hits.map((h: { detail: string }) => h.detail))
      cursor = page.cursor
      if (!cursor) break
    }
    expect(labels.sort()).toEqual([
      "endpoint /py",
      "next route",
      "react hook useItems",
      "route GET /other",
      "route POST /real",
    ])
  }
  expect((await data({ intent: "routes", query: "/real", match: "exact" })).hits).toHaveLength(1)
})

test("config is metadata-only, handles explicit files and filters by query without poisoning subsequent searches", async () => {
  await put("index.ts", "export const config=1")
  await put("package.json", "{}")
  await put("tsconfig.json", "{}")
  const reads: string[] = []
  const result = await map(
    root,
    { query: "package", intent: "config", zoom: 2 },
    async (action, path) => {
      if (action === "read") reads.push(path)
    },
    AbortSignal.timeout(2000),
  )
  expect(reads).toEqual([])
  expect(result).toContain("package.json:1 config")
  expect(result).not.toContain("tsconfig")
  expect(await run({ query: "missing", intent: "config" })).toContain("no_matches")
  expect((await data({ intent: "config", query: "*" })).hits).toHaveLength(2)
  expect(await run({ intent: "config", query: "*", scope: "package.json" })).toContain("package.json:1 config")
})

test("error intent excludes strings, comments and imports but keeps inline throw and reject origins", async () => {
  await put(
    "index.ts",
    `import './error'\nconst message='throw new Error()'\n// throw new Error()\nfunction fail(){throw new Error('test')}\nPromise.reject('failure')`,
  )
  const page = await data({ query: "*", intent: "error", zoom: 2 })
  expect(page.hits.map((h: { line: number }) => h.line)).toEqual([4, 5])
  expect(page.hits.every((h: { detail: string }) => h.detail === "error origin")).toBe(true)
})

test("all exports survive same-line declarations and default exports never bind as named functions", async () => {
  await put("api.ts", "export function first() {} export function second() {}\nexport default function target() {}")
  await put("client.ts", "import {target} from './api'\ntarget()")
  const page = await data({ query: "*", intent: "exports", scope: "api.ts" })
  expect(page.hits.map((h: { symbol: string }) => h.symbol)).toEqual(["first", "second", "target"])
  expect(await run({ intent: "callers" })).not.toContain("R client.ts")
})

test("reverse wildcard returns actual consumers and targetFile isolates relationships", async () => {
  await put("api.ts", "export function target() {}")
  await put("index.ts", "import {target} from './api'\nimport './other'\nfunction main(){target()}")
  await put("other.ts", "export function other(){}")
  for (const intent of ["dependents", "impact"] as const) {
    const result = await data({ intent, query: "*", targetFile: "api.ts", zoom: 2, cochange: false })
    expect(result.hits.map((h: { kind: string }) => h.kind).sort()).toEqual(["call", "import"])
    expect(await run({ intent, query: "missing", targetFile: "api.ts", zoom: 2, cochange: false })).toContain(
      "no_matches",
    )
  }
})

test("TS binds typed arrows, generics, optional calls, templates and destructuring; skips shadowed parameters", async () => {
  await put(
    "a.ts",
    [
      "function target<T>() {}",
      "function outer({x}: {x:number}) { target(); target() }",
      "function shadow(target:Function) { target() }",
      "const typed = (n: number): void => target<number>()",
      "function other() { const m = require('./b'); target?.() }",
      "function template() { return `${target()}` }",
    ].join("\n"),
  )
  const out = await data({ intent: "callers", match: "exact" })
  expect(out.hits.map((h: any) => h.symbol)).toEqual(["outer", "outer", "typed", "other", "template"])
  expect(out.hits[0].col).not.toBe(out.hits[1].col)
  expect(out.hits.every((h: any) => h.conf === "R")).toBe(true)
})

test("distinguishes class methods and caller root files", async () => {
  await put("a.ts", "class A { target() {} go(){ this.target() } }\nclass B { target() {} go(){ this.target() } }")
  await put("b.ts", "function target() {}\nfunction wrong() { target() }")
  const out = await run({ intent: "callers", targetFile: "a.ts", match: "exact" })
  expect(out).toContain("A.go calls a.ts:A.target")
  expect(out).toContain("B.go calls a.ts:B.target")
  expect(out).not.toContain("wrong")
})

test("references include callbacks without reporting them as calls", async () => {
  await put("a.ts", "function target() {}\nregister(target)")
  expect(await run({ intent: "references" })).toContain("references a.ts:target")
  expect(await run({ intent: "callers" })).toContain("no_matches")
})

test("exact match retains stopword identifiers and ignores unrelated file declarations", async () => {
  await put("find.ts", "function find() {}\nfunction Find() {}\nfunction findItem() {}")
  const out = await run({ query: "find", match: "exact" })
  expect(out).toContain("function find")
  expect(out).not.toContain("function Find")
  expect(out).not.toContain("findItem")
})

test("exports wildcard, filters, type-only cycles and explicit companions", async () => {
  await put(
    "a.ts",
    "import type { B } from './b'\nexport interface A {}\nexport const target = () => {}\nfunction hidden() {}",
  )
  await put("b.ts", "import './a'\nexport interface B {}")
  await put("test/a.test.ts", "target()")
  const out = await run({ scope: "a.ts", intent: "exports", query: "*" })
  expect(out).toContain("interface A")
  expect(out).toContain("target")
  expect(out).not.toContain("hidden")
  expect(await run({ query: "*", intent: "cycles" })).toContain("no_matches")
  expect(await run({ targetFile: "a.ts", intent: "related", cochange: false })).toContain("companion a.ts")
  for (const filter of [{ ext: ["py"] }, { exclude: ["*.ts"] }, { include: ["lib/**"] }])
    expect(await run({ scope: "a.ts", ...filter })).toContain("no_matches")
})

test("filters ancestor ignores, configs and route fixture strings", async () => {
  await put("lib/.cartoignore", "skip.ts\n")
  await put("lib/sub/skip.ts", "function target() {}")
  await put("lib/sub/app.ts", `// app.get('/comment')\nconst fixture = "app.post('/fake')"\napp.get('/real')`)
  await put("package.json", "{}")
  expect(await run({ scope: "lib/sub/skip.ts" })).toContain("no_matches")
  expect(await run({ scope: "lib/sub" })).not.toContain("skip.ts")
  expect(await run({ query: "*", intent: "config", include: ["lib/**"] })).not.toContain("package.json")
  const out = await run({ intent: "routes", query: "*" })
  expect(out).toContain("GET /real")
  expect(out).not.toMatch(/comment|fake/)
})

test("invalid and foreign resumes leave cursor usable, successful resume is atomic", async () => {
  await put("a.ts", "function target() {}")
  const cursor = cursorOf(await run({ steps: 1 }))
  expect(cursor).toBeTruthy()
  expect(await run({ cursor, query: "wrong" })).toContain("invalid_cursor")
  expect(await run({ cursor }, "two")).toContain("invalid_cursor")
  expect(await run({ cursor, ext: ["go"] })).toContain("invalid_cursor")
  const pages = await Promise.all([run({ cursor }), run({ cursor })])
  expect(pages.filter((p) => p.includes("invalid_cursor"))).toHaveLength(1)
  expect(pages.join(" ")).toContain("function target")
})

test("editing a scanned file invalidates graph continuation", async () => {
  await put("a.ts", "function target() {}")
  await put("b.ts", "target()")
  const cursor = cursorOf(await run({ steps: 2, intent: "trace" }))
  expect(cursor).toBeTruthy()
  await put("a.ts", "function replaced() {}")
  expect(await run({ cursor })).toContain("stale_cursor")
})

test("read-only host never creates repo persistence and negative cache reauthorizes", async () => {
  await put(".carto.json", JSON.stringify({ cache: { persistent: true } }))
  await put("a.ts", "function unrelated() {}")
  await run({})
  expect(await stat(join(root, ".carto-cache.json")).catch(() => undefined)).toBeUndefined()
  await expect(
    map(
      root,
      { query: "target", preset: "full" },
      async (a, p) => {
        if (a === "read" && p.endsWith("a.ts")) throw Error("denied")
      },
      AbortSignal.timeout(1000),
      { session: "one", readOnly: true },
    ),
  ).rejects.toThrow("denied")
})

test("wrong LSP symbol or line cannot promote declaration", async () => {
  for (const [name, line] of [
    ["wrong", 2],
    ["target", 3],
  ] as const) {
    const bridge = probeLspBridge({ lsp: { documentSymbol: () => [{ name, range: { start: { line } } }] } })!
    expect(
      await bridge.verify(
        { symbol: "target", line: 3, file: "a.ts", absPath: join(root, "a.ts"), kind: "decl" },
        AbortSignal.timeout(500),
      ),
    ).toBe(false)
  }
})

test("clean Git, Unicode paths and deleted files", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" })
  git("init", "-q")
  await put("index.ts", "export function target() {}")
  git("add", ".")
  git(
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  )
  expect(await run({ intent: "changes", query: "*" })).toContain("no_matches")
  await rm(join(root, "index.ts"))
  await put("界.ts", "")
  const out = await run({ intent: "changes", query: "*" })
  expect(out).toContain("界.ts:1 changed")
  expect(out).toContain("index.ts:1 changed")
})

test("shard brief continuation and combined layout preserve every coordinate", async () => {
  await put("package.json", "{}")
  for (let i = 0; i < 8; i++) await put(`lib${i}/a.ts`, "function target() {}")
  const q = { intent: "architecture", query: "*", zoom: 0 } as const
  const expected = (await data(q)).hits.map((h: any) => h.file)
  let brief = await data({ ...q, shards: 8, bytes: 128 })
  const cursors = [...brief.cursors]
  for (let page = 0; brief.cursor && page < 10; page++) {
    brief = await data({ ...q, cursor: brief.cursor, bytes: 128 })
    cursors.push(...brief.cursors)
  }
  expect(cursors).toHaveLength(8)
  const results = await Promise.all(cursors.map((cursor) => data({ ...q, cursor, bytes: 2048 })))
  expect(results.flatMap((p) => p.hits.map((h: any) => h.file)).sort()).toEqual(expected.sort())
})

test("wide directories and queues retain low priority candidates beyond 512", async () => {
  for (let n = 0; n < 540; n += 30)
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        put(`${String(n + i).padStart(3, "0")}.py`, n + i === 539 ? "def target(): pass" : "# filler"),
      ),
    )
  let cursor: string | undefined,
    out = ""
  for (let page = 0; page < 12; page++) {
    out = await run({ cursor, steps: 64 })
    cursor = cursorOf(out)
    if (!cursor) break
  }
  expect(out).toContain("539.py:1 def target")
  expect(out).toContain("STOP complete")
}, 30000)

test("pagination preserves peeks, cumulative stamps and JSON budget", async () => {
  await put("a.ts", Array.from({ length: 24 }, (_, i) => `function target${i}() {}`).join("\n"))
  const cursor = cursorOf(await run({ peek: 1, bytes: 180 }))
  expect(cursor).toBeTruthy()
  expect(await run({ cursor, bytes: 2048 })).toContain("| function target")
  expect(await run({ since: "s_missing" })).toContain("invalid_stamp")
  for (const bytes of [128, 160, 197, 256, 512, 1024, 2048]) {
    const raw = await run({ bytes, format: "json", stats: true })
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(bytes)
    expect(JSON.parse(raw).hits).toBeArray()
  }
})

test("baseUrl, CommonJS, local exports and type-only imports", async () => {
  await put("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "src" } }))
  await put("src/foo.ts", "function target() {}\nexport { target as exposed }")
  await put("entry.ts", "const { exposed: use } = require('foo')\nuse()")
  expect(await run({ intent: "callers" })).toContain("calls src/foo.ts:target")
})

test("typed language declarations and Python docstrings", async () => {
  for (const [file, line] of [
    ["a.kt", "fun target() {"],
    ["a.java", "public void target() {"],
    ["a.cc", "int target() {"],
  ]) {
    await put(file, line)
    expect(await run({ scope: file })).toContain("function target")
  }
  await put("a.py", '"""\ndef target(): pass\n"""')
  expect(await run({ scope: "a.py" })).toContain("no_matches")
})

test("relative TypeScript extends and pnpm workspace packages resolve inside repository", async () => {
  await put("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n")
  await put("packages/pkg/package.json", JSON.stringify({ name: "pkg", main: "src/index.ts" }))
  await put("packages/pkg/src/index.ts", "export function target() {}")
  await put("base.json", JSON.stringify({ compilerOptions: { paths: { "@pkg": ["packages/pkg/src/index"] } } }))
  await put("app/tsconfig.json", JSON.stringify({ extends: "../base.json" }))
  await put("app/a.ts", "import {target} from '@pkg'\ntarget()")
  await put("app/b.ts", "import {target} from 'pkg'\ntarget()")
  const out = await run({ intent: "callers" })
  expect(out).toContain("R app/a.ts:2")
  expect(out).toContain("R app/b.ts:2")
})
