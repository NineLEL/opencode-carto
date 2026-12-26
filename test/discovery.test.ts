import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, validIntents, type Query, type Intent } from "../src/map"
import { interpret } from "../src/questions"

const examples: Record<Intent, string> = {
  understand: "Show the repository layout",
  architecture: "Show entry points",
  concept: "How does caching work?",
  context: "Show context for submit",
  definitions: "Where is save defined?",
  usages: "Where is save used?",
  implementations: "What implements Store?",
  hierarchy: "Show the hierarchy of Base",
  flow: "How does x flow through run?",
  references: "Find references to save",
  callers: "Who calls save?",
  callees: "What does run call?",
  trace: "Trace callers of save",
  tests: "Which tests call save?",
  path: "How does run reach save?",
  "call-tree": "Show the call tree for run",
  "module-path": "Import path from main.ts to api.ts",
  modules: "Show the module graph",
  diagram: "Draw a dependency diagram",
  boundaries: "Show module boundaries",
  health: "Show module health",
  cycles: "Find dependency cycles",
  unused: "Find unused functions",
  "unused-exports": "Show unused exports",
  dependencies: "What does main.ts import?",
  dependents: "Who imports api.ts?",
  related: "Find files related to api.ts",
  exports: "Show exports of api.ts",
  extend: "Where can I extend save?",
  debug: "Where should I debug save?",
  test: "Find tests for save",
  impact: "What changes if I rename save?",
  error: "Where is RangeError thrown?",
  routes: "Show routes",
  config: "List config files",
  history: "Show history of save in api.ts",
  changes: "Which files changed?",
  "changed-impact": "What is affected by my changes?",
}

test("all public intents have a question form and a literal escape hatch", () => {
  expect(Object.keys(examples).sort()).toEqual([...validIntents].sort())
  for (const [intent, query] of Object.entries(examples)) {
    expect(interpret({ query }).intent).toBe(intent as Intent)
    for (const options of [{ intent: "understand" as const }, { strict: true }, { match: "exact" as const }]) {
      const input = { query, ...options }
      expect(interpret(input)).toBe(input)
    }
  }
})

test("invalid paths, conflicts and incomplete questions stay literal", () => {
  for (const input of [
    { query: "Who imports ../api.ts?" },
    { query: "Show history of save in /api.ts" },
    { query: examples.history, scope: "main.ts" },
    { query: "Show history of save in src/api.ts", targetFile: "src/other.ts" },
    { query: examples.dependencies, scope: "lib" },
    { query: examples.dependents, targetFile: "other.ts" },
    { query: "Find unused" },
    { query: "Show exports of several files" },
  ])
    expect(interpret(input)).toBe(input)
  expect(interpret({ query: "Who imports src\\例🌱.ts?" })).toMatchObject({ targetFile: "src/例🌱.ts" })
  expect(interpret({ query: "Show history of save in src/api.ts", targetFile: "src/api.ts" })).toMatchObject({
    intent: "history",
    scope: "src/api.ts",
    query: "save",
  })
})

test("file questions narrow a parent scope on the first page and on resume", () =>
  fixture(async (root) => {
    const src = join(root, "src")
    await mkdir(src)
    await writeFile(
      join(src, "api.ts"),
      Array.from({ length: 12 }, (_, i) => `export function save${i}(){}`).join("\n"),
    )
    await writeFile(join(src, "client.ts"), "import {save0} from './api'\nsave0()")
    const page = async (input: Query) => JSON.parse(await search(root, { format: "json", ...input }))
    const query = "Show exports of src/api.ts"
    const first = await page({ query, scope: "src/", bytes: 384 })
    expect(first.stop).toBe("output")
    expect(first.hits[0].file).toBe("src/api.ts")
    expect((await page({ query, scope: "other", cursor: first.cursor })).stop).toBe("invalid_cursor")
    const second = await page({ query, scope: "src", cursor: first.cursor })
    expect(second.hits[0].file).toBe("src/api.ts")
    expect(second.hits[0].symbol).not.toBe(first.hits[0].symbol)
    const deps = await page({ query: "What does src/client.ts import?", scope: "src" })
    expect(deps.hits).toMatchObject([{ file: "src/client.ts", target: "src/api.ts" }])
    const callers = await page({ query: "Who calls save0?", targetFile: "src\\api.ts" })
    expect(callers.hits).toMatchObject([{ file: "src/client.ts", target: "src/api.ts:save0" }])
    expect(interpret({ query: "Show history of save0 in src/api.ts", scope: "src" }).scope).toBe("src/api.ts")
    for (const scope of ["/", "../src", "sr", "src-old"]) {
      const input = { query, scope }
      expect(interpret(input)).toBe(input)
    }
  }))

async function fixture(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "carto-discovery-"))
  try {
    const files = {
      "api.ts": "export function save(){}\nfunction secret(){}",
      "other.ts": "export function save(){}\nexport function run(){save()}",
      "main.ts":
        "import {save} from './api'\nexport function run(){save()}\napp.get('/status', run)\nthrow new RangeError()",
      "api.test.ts": "import {save} from './api'\nsave()",
      "tsconfig.json": "{}",
    }
    await Promise.all(Object.entries(files).map(([path, content]) => writeFile(join(root, path), content)))
    await check(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const search = (root: string, input: Query) =>
  map(root, input, async () => {}, AbortSignal.timeout(10000), { readOnly: true })

test("root navigation returns import and rename evidence on the first page", () =>
  fixture(async (root) => {
    const query = "save"
    const scope = "."
    const imports = await search(root, { query, scope, intent: "usages", peek: 1, targetFile: "api.ts" })
    expect(imports).toContain("main.ts:1 save imports api.ts:save")
    expect(imports).toContain("main.ts:2 save calls api.ts:save")
    for (const depth of [2, 3]) {
      const refs = await search(root, { query, scope, intent: "references", depth, peek: depth })
      expect(refs).toContain("main.ts:2")
    }
    expect(await search(root, { query, scope: "../src", intent: "references" })).toContain("invalid_scope")
  }))

test("old host facts expire on upgrade and current facts survive a fresh session", async () => {
  const { createHash } = await import("node:crypto")
  const { factStore } = await import("../src/facts")
  const digest = (text: string) => createHash("sha256").update(text).digest("hex")
  const root = "/project"
  const file = "client.js"
  const content = "new Make()\nMake()"
  const calls = [1, 2].map((line) => ({ name: "Make", line, col: line === 1 ? 5 : 1, owner: "run" }))
  const graph = { file, calls, symbols: [], imports: [] }
  let value = JSON.stringify({
    id: digest(`syntax-v3\0${root}\0${file}`),
    time: Date.now(),
    hash: digest(content),
    checksum: digest(JSON.stringify(graph)),
    graph,
  })
  const storage = {
    get: async () => value,
    set: async (_key: string, data: string) => {
      value = data
    },
  }
  const store = () => factStore(storage, root, AbortSignal.timeout(5000), 60000, 1)
  expect(await store().read(file, content)).toBeUndefined()
  const fresh = { ...graph, calls: [{ ...calls[0], construct: true }, calls[1]] }
  await store().write(file, content, fresh)
  expect(await store().read(file, content)).toEqual(fresh)
})

test("ordinary callers distinguish construction from direct invocation", () =>
  fixture(async (root) => {
    await writeFile(join(root, "factory.js"), "export function Factory() {}")
    await writeFile(
      join(root, "client.js"),
      "import { Factory as Make } from './factory.js'\nnew Make()\nnew (Make)()\nMake()",
    )
    const query = "Factory"
    const calls = JSON.parse(await search(root, { query, intent: "callers", format: "json" }))
    expect(calls.hits.map((h: { line: number }) => h.line)).toEqual([4])
    const uses = JSON.parse(await search(root, { query, intent: "usages", format: "json", bytes: 4096 }))
    expect(uses.hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ line: 2, kind: "constructs" }),
        expect.objectContaining({ line: 3, kind: "constructs" }),
        expect.objectContaining({ line: 4, kind: "calls" }),
      ]),
    )
    const refs = JSON.parse(await search(root, { query, intent: "references", format: "json", bytes: 4096 }))
    expect(refs.hits.map((h: { line: number }) => h.line).sort()).toEqual([2, 3, 4])
    await writeFile(join(root, "client.js"), "import * as api from './factory.js'\nnew api.Factory(api.Factory())")
    const nested = JSON.parse(await search(root, { query, intent: "callers", format: "json" }))
    expect(nested.hits).toMatchObject([{ line: 2, col: 21 }])
  }))

test("descriptive origins trace a named destination without inventing a path", () => {
  const query = "How does the request handler reach save?"
  expect(interpret({ query })).toMatchObject({ query: "save", intent: "trace", match: "exact" })
  expect(interpret({ query, strict: true }).query).toBe(query)
  expect(interpret({ query, to: "other" }).query).toBe(query)
  expect(interpret({ query: "How does run reach save?" }).intent).toBe("path")
})

test("concept queries prioritize source over same-named benchmark helpers without excluding them", () =>
  fixture(async (root) => {
    for (const dir of ["bench", "src"]) {
      await mkdir(join(root, dir))
      await writeFile(join(root, dir, "helpers.ts"), "export function hydrate() {}")
    }
    const response = await search(root, { intent: "concept", query: "hydrate", format: "json" })
    expect(JSON.parse(response).hits.map((hit: { file: string }) => hit.file)).toEqual([
      "src/helpers.ts",
      "bench/helpers.ts",
    ])
  }))

test("caller and trace searches show application edges before benchmark edges at the same hop", () =>
  fixture(async (root) => {
    for (const dir of ["bench", "src"]) {
      await mkdir(join(root, dir))
      await writeFile(join(root, dir, "client.ts"), "import {save} from '../api'\nexport function run(){save()}")
    }
    for (const intent of ["trace", "callers"] as const) {
      const response = await search(root, { intent, query: "save", targetFile: "api.ts", format: "json", bytes: 4096 })
      const files = JSON.parse(response).hits.map((hit: { file: string }) => hit.file)
      expect(files).toContain("src/client.ts")
      expect(files.indexOf("src/client.ts")).toBeLessThan(files.indexOf("bench/client.ts"))
    }
  }))

test("unconfigured graphs reach beyond 24 candidates while respecting smaller explicit budgets", () =>
  fixture(async (root) => {
    for (let i = 0; i < 28; i++) await writeFile(join(root, `file${i}.ts`), "export const value = 1")
    const query = "Who calls save?"
    for (const input of [
      { query },
      { query: "save", intent: "callers" as const },
      { query: "Where is save defined?" },
      { query: "How does run reach save?", targetFile: "main.ts", toFile: "api.ts" },
    ]) {
      const raw = await search(root, { ...input, format: "json" })
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(768)
      const page = JSON.parse(raw)
      expect(page.stop).toBe("complete")
      expect(page.hits.length).toBeGreaterThan(0)
    }
    expect(await search(root, { query, preset: "normal" })).toContain("STOP steps 24/24")
    expect(await search(root, { query, steps: 3 })).toContain("STOP steps 3/3")
    expect(await search(root, { query: "absent" })).toContain("STOP steps 24/24")
    await writeFile(join(root, ".carto.json"), JSON.stringify({ preset: "quick" }))
    const page = JSON.parse(await search(root, { query, format: "json" }))
    expect(page.stop).toBe("steps")
    expect(page.cursor).toBeTruthy()
    expect(await search(root, { query, cursor: page.cursor })).toContain("main.ts")
    expect(await search(root, { query, steps: 64, bytes: 128, format: "json" })).toContain('"output"')
  }))

test("file and project questions return focused evidence without extra arguments", () =>
  fixture(async (root) => {
    for (const [intent, result] of [
      ["dependencies", "main.ts:1 imports api.ts"],
      ["dependents", "main.ts:1 imports api.ts"],
      ["related", "api.test.ts:1 companion api.ts"],
      ["exports", "function save"],
      ["architecture", "entry candidate"],
      ["modules", "imports api.ts"],
      ["diagram", '"main.ts" -> "api.ts"'],
      ["health", "consumers="],
      ["unused", "secret"],
      ["unused-exports", "run"],
      ["config", "tsconfig.json"],
      ["routes", "/status"],
      ["error", "main.ts:4 error origin"],
    ] as const) {
      const answer = await search(root, { query: examples[intent] })
      expect(answer).toContain(result)
      if (["dependencies", "dependents", "exports"].includes(intent)) expect(answer).not.toContain("other.ts")
    }
  }))

test("ambiguous endpoints, missing names and empty searches have actionable, bounded hints", () =>
  fixture(async (root) => {
    const page = async (input: Query) => JSON.parse(await search(root, { format: "json", ...input }))
    expect((await page({ query: examples.path })).hint).toContain("targetFile and toFile")
    expect((await page({ query: examples.path, targetFile: "main.ts" })).hint).toContain("toFile")
    expect((await page({ query: examples.path, targetFile: "main.ts", toFile: "api.ts" })).hint).toBeUndefined()
    expect((await page({ query: "Who calls nope?" })).hint).toContain("references")
    expect((await page({ query: "Who calls `it`?" })).hint).toContain("references")
    for (const format of ["default", "pointer", "json"] as const) {
      for (const query of ["What calls this function?", "What changes if I rename it?"]) {
        const result = await search(root, { query, format, bytes: 128 })
        expect(Buffer.byteLength(result)).toBeLessThanOrEqual(128)
        expect(result).toContain("Name the symbol")
      }
      expect(await search(root, { query: examples.callers, format })).toContain("targetFile")
    }
    let current = await page({ query: examples.callers, steps: 2, bytes: 300 })
    for (let i = 0; current.cursor && i < 20; i++)
      current = await page({ query: examples.callers, cursor: current.cursor })
    expect(current.stop).toBe("complete")
    expect(current.hint).toContain("targetFile")
  }))

test("every intent handles empty and invalid scopes in all formats at both budget limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-empty-"))
  try {
    for (const [intent, query] of Object.entries(examples))
      for (const format of ["json", "default", "pointer"] as const)
        for (const bytes of [128, 2048]) {
          const bad = await search(root, { query: "absent", intent: intent as Intent, format, bytes, scope: "../bad" })
          expect(Buffer.byteLength(bad)).toBeLessThanOrEqual(bytes)
          expect(format === "json" ? JSON.parse(bad).stop : bad).toContain("invalid_scope")
          const raw = await search(root, { query, format, bytes, include: ["**/*.ts"], cochange: false })
          expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(bytes)
          const stop = format === "json" ? JSON.parse(raw).stop : /^STOP (\w+)/m.exec(raw)?.[1]
          expect(["no_matches", "invalid_scope", "partial"]).toContain(stop)
          if (format === "json") expect(JSON.parse(raw).hits).toEqual([])
        }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
