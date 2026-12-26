import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { PERSISTENT_CACHE_VERSION, sessionFileCache, sessionNegativeLedger, sessionStampStore } from "../src/cache"
import { map, type Query } from "../src/map"

const execFileAsync = promisify(execFile)

let root: string
const allow = async () => {}
const run = (options: Partial<Query> = {}, extra?: Parameters<typeof map>[4]) =>
  map(root, { query: "login", ...options }, allow, AbortSignal.timeout(5000), extra)

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd, windowsHide: true })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-feat-"))
  sessionFileCache.clear()
  sessionNegativeLedger.clear()
  sessionStampStore.clear()
  for (const dir of ["src", "lib", "test"]) await mkdir(join(root, dir))
  await writeFile(
    join(root, "src/login.ts"),
    'export function login(user: string): boolean {\n  const secret = "never-persist"\n  return Boolean(user)\n}\n',
  )
  await writeFile(
    join(root, "src/index.ts"),
    'import { login } from "./login"\nexport function start() {\n  return login("a")\n}\n',
  )
  await writeFile(join(root, "lib/helper.ts"), "export function loginHelper() {\n  return 1\n}\n")
  await writeFile(join(root, "test/login.test.ts"), 'login("test")\n')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("reverse lookups find named imports through unrelated module names and warm caches", async () => {
  await writeFile(join(root, ".carto.json"), JSON.stringify({ cache: { enabled: true, persistent: true } }))
  await writeFile(join(root, "src/config.ts"), "export function loadCartoConfig() {}")
  await writeFile(
    join(root, "src/consumer.ts"),
    [
      "import {",
      "  loadCartoConfig,",
      '} from "./config"',
      "const config = await loadCartoConfig()",
      "// loadCartoConfig()",
      'const s = "loadCartoConfig()"',
    ].join("\n"),
  )
  const options = { query: "loadCartoConfig", scope: "src/consumer.ts", match: "exact" } as const
  await run(options)
  sessionFileCache.clear()
  const imports = await run({ ...options, intent: "dependents" })
  expect(imports).toContain("R src/consumer.ts:1 imports src/config.ts")
  expect(imports).not.toContain("calls?")
  for (const intent of ["dependents", "impact"] as const) {
    const result = await run({ ...options, intent, zoom: 2 })
    expect(result).toContain("R src/consumer.ts:1 imports src/config.ts")
    expect(result).toContain("H src/consumer.ts:4 calls? loadCartoConfig")
    expect(result.match(/calls\?/g)).toHaveLength(1)
  }
})

test("exact reverse searches recognize both names of renamed bindings", async () => {
  await writeFile(join(root, "src/barrel.ts"), 'export { loadConfig as readConfig } from "./helper"')
  await writeFile(join(root, "src/helper.ts"), "export function loadConfig() {}")
  await writeFile(join(root, "src/client.py"), "from helper import loadConfig as readConfig")
  for (const query of ["loadConfig", "readConfig"]) {
    const result = await run({ scope: "src", query, match: "exact", intent: "dependents" })
    expect(result).toContain("R src/barrel.ts:1 re-exports src/helper.ts")
    expect(result).toContain("src/client.py:1 imports")
  }
})

test("call scans cross the head window without mixing cache coverage or line numbers", async () => {
  await writeFile(join(root, ".carto.json"), JSON.stringify({ cache: { enabled: true, persistent: true } }))
  const scope = "src/large.ts"
  await writeFile(join(root, scope), "// 界\n".repeat(6000) + "login()\n")
  expect(await run({ scope, sample: "head" })).toContain("truncated >32KB")
  for (const intent of ["dependents", "impact", "understand"] as const) {
    const result = await run({ scope, intent, zoom: 2, checkStale: true })
    expect(result).toContain("src/large.ts:6001 calls? login")
    expect(result).not.toMatch(/STALE|truncated/)
  }
  expect(await run({ scope, zoom: 2, sample: "head" })).toContain("truncated >32KB")
  expect(await run({ scope })).not.toContain("truncated")
  expect(await run({ scope, sample: "head" })).toContain("truncated >32KB")
  await writeFile(join(root, scope), "// padding\n".repeat(14000) + "login()\n")
  const limited = await run({ scope, intent: "dependents", zoom: 2 })
  expect(limited).toContain("truncated >128KB")
  expect(limited).toContain("STOP partial")
  expect(limited).not.toContain("calls?")
})

test("parallel shard briefs partition deterministically without duplicates and preserve filters", async () => {
  await writeFile(join(root, "src/alpha.ts"), "export function loginAlpha() {}\n")
  await writeFile(join(root, "src/beta.ts"), "export function loginBeta() {}\n")
  await writeFile(join(root, "lib/gamma.py"), "def login_gamma():\n    return 1\n")
  const brief = await run({ shards: 3, ext: ["ts"], kind: ["function"], bytes: 768 })
  expect(brief).toContain("SHARDS 3")
  const cursorMatches = [...brief.matchAll(/NEXT cursor=(c_[a-z0-9]+) shard=(\d+)\/3/g)]
  expect(cursorMatches.length).toBe(3)
  const seenRows = new Set<string>()
  const allRows: string[] = []
  for (const match of cursorMatches) {
    const chunk = await run({ cursor: match[1] })
    expect(chunk).toContain("STOP ")
    expect(chunk).not.toContain("gamma.py")
    const rows = chunk.split("\n").filter((l) => /^(D|R|H) /.test(l))
    for (const row of rows) {
      expect(seenRows.has(row)).toBe(false)
      seenRows.add(row)
      allRows.push(row)
    }
  }
  expect(allRows.some((r) => r.includes("src/login.ts"))).toBe(true)
  expect(allRows.some((r) => r.includes("lib/helper.ts"))).toBe(true)
  expect(allRows.some((r) => r.includes("src/alpha.ts"))).toBe(true)
  expect(allRows.some((r) => r.includes("src/beta.ts"))).toBe(true)

  const clipped = await run({ shards: 4, bytes: 128 })
  expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(128)
  expect(clipped).toContain("STOP output")
  expect(clipped).toContain("clipped")
})

test("pointer mode emits compact coordinates and strips prose, signatures, and peeks", async () => {
  const normal = await run({ zoom: 2, signatures: true, peek: 3, stats: true, bytes: 1024 })
  const pointer = await run({ zoom: 2, signatures: true, peek: 3, format: "pointer", stats: true, bytes: 1024 })
  expect(Buffer.byteLength(pointer, "utf8")).toBeLessThan(Buffer.byteLength(normal, "utf8"))
  expect(pointer).not.toContain(" — ")
  expect(pointer).not.toContain("| ")
  expect(pointer).not.toContain("entry candidate")
  expect(pointer).not.toContain("calls?")
  expect(pointer).toContain("STOP ")
  expect(pointer).toContain("STATS ")
  const coordLines = pointer.split("\n").filter((l) => /^(D|R|H) /.test(l))
  expect(coordLines.length).toBeGreaterThan(0)
  for (const line of coordLines) {
    expect(/^(D|R|H) [^\s]+(?::\d+(?::\d+)?(?: \S+)?|\/)$/.test(line)).toBe(true)
  }
  for (let i = 0; i < 5; i++) {
    await writeFile(join(root, `src/login${i}.ts`), `export function login${i}() {}`)
  }
  const compactPointer = await run({ scope: "src", query: "login", format: "pointer", compact: true, bytes: 1024 })
  expect(compactPointer).toContain("@ src/")
})

test("snippet peeks attach 1-5 lines, skip comment-only neighbors, clip safely, and respect pointer mode", async () => {
  await writeFile(
    join(root, "src/commented.ts"),
    ["// leading comment", "export function loginPeek() {", '  const emoji = "界界界"', "  return emoji", "}"].join(
      "\n",
    ),
  )
  const peeked = await run({ scope: "src/commented.ts", query: "loginPeek", peek: 3, bytes: 512 })
  expect(peeked).toContain("H src/commented.ts:2 function loginPeek")
  expect(peeked).toContain("  2| export function loginPeek() {")
  expect(peeked).not.toContain("// leading comment")
  expect(peeked).toContain("STOP ")

  const tight = await run({ scope: "src/commented.ts", query: "loginPeek", peek: 5, bytes: 160 })
  expect(Buffer.byteLength(tight, "utf8")).toBeLessThanOrEqual(160)
  expect(tight).toContain("H src/commented.ts:2 function loginPeek")
  expect(tight).toContain("STOP ")
  expect(tight).not.toContain("\uFFFD")

  const pointerIgnored = await run({ scope: "src/commented.ts", query: "loginPeek", peek: 3, format: "pointer" })
  expect(pointerIgnored).not.toContain("| ")
})

test("negative-space ledger caches no_matches, invalidates on file change, and honors cache.enabled false", async () => {
  const first = await run({ scope: "test", query: "nonexistentSymbol" })
  expect(first).toContain("STOP no_matches")
  expect(first).not.toContain("cached")

  const second = await run({ scope: "test", query: "nonexistentSymbol" })
  expect(second).toContain("STOP no_matches 0/")
  expect(second).toContain("cached")

  await writeFile(join(root, "test/newfile.ts"), "export function nonexistentSymbol() {}\n")
  const third = await run({ scope: "test", query: "nonexistentSymbol" })
  expect(third).toContain("nonexistentSymbol")
  expect(third).not.toContain("cached")

  await writeFile(join(root, ".carto.json"), JSON.stringify({ cache: { enabled: false } }))
  const miss1 = await run({ scope: "test", query: "stillMissing" })
  expect(miss1).toContain("STOP no_matches")
  expect(miss1).not.toContain("cached")
  const miss2 = await run({ scope: "test", query: "stillMissing" })
  expect(miss2).toContain("STOP no_matches")
  expect(miss2).not.toContain("cached")
})

test("hash-stamped stale guards detect mtime and same-size content edits and invalidate caches", async () => {
  await writeFile(join(root, ".carto.json"), JSON.stringify({ cache: { enabled: true } }))
  await writeFile(join(root, "src/stamp.ts"), "export function loginAAA() {}\n")
  const first = await run({ scope: "src/stamp.ts", query: "login" })
  expect(first).toContain("loginAAA")
  const stampMatch = /STAMP (s_[a-f0-9]+)/.exec(first)
  expect(stampMatch).toBeTruthy()
  const statBefore = await lstat(join(root, "src/stamp.ts"))

  await writeFile(join(root, "src/stamp.ts"), "export function loginBBB() {}\n")
  await utimes(join(root, "src/stamp.ts"), statBefore.atime, statBefore.mtime)
  const sameSizeStale = await run({ scope: "src/stamp.ts", query: "login", since: stampMatch![1], checkStale: true })
  expect(sameSizeStale).toContain("STALE src/stamp.ts")
  expect(sameSizeStale).toContain("loginBBB")
  expect(sameSizeStale).not.toContain("loginAAA")

  const secondStamp = /STAMP (s_[a-f0-9]+)/.exec(sameSizeStale)
  expect(secondStamp).toBeTruthy()
  await writeFile(join(root, "src/stamp.ts"), "export function loginCCCLonger() {}\n")
  const bySince = await run({ scope: "src/stamp.ts", query: "login", since: secondStamp![1] })
  expect(bySince).toContain("STALE src/stamp.ts")
  expect(bySince).toContain("loginCCCLonger")
})

test("adaptive budget starts conservative and expands smoothly without exceeding ceilings", async () => {
  for (let i = 0; i < 10; i++) {
    await writeFile(
      join(root, `src/mod${i}.ts`),
      `import { login } from "./login"\nexport function call${i}() { return login("x") }\n`,
    )
  }
  const narrow = await run({
    scope: "src/login.ts",
    query: "login",
    match: "exact",
    adaptive: true,
    steps: 40,
    bytes: 1024,
  })
  const narrowSteps = /STOP \w+ (\d+)\/(\d+)/.exec(narrow)
  expect(narrowSteps).toBeTruthy()
  expect(Number(narrowSteps![2])).toBeLessThan(40)

  const broad = await run({ query: "login", intent: "impact", preset: "auto", steps: 20, bytes: 512 })
  const broadSteps = /STOP \w+ (\d+)\/(\d+)/.exec(broad)
  expect(broadSteps).toBeTruthy()
  expect(Number(broadSteps![2])).toBeLessThanOrEqual(20)
  expect(Buffer.byteLength(broad, "utf8")).toBeLessThanOrEqual(512)
})

test("LSP bridge promotes verified H hits to R and fails open on errors, timeouts, missing support, and permission denials", async () => {
  const hostContext = {
    lsp: {
      documentSymbol: async () => [{ name: "login", range: { start: { line: 0, character: 0 } } }],
      definition: async () => [
        { uri: pathToFileURL(join(root, "src/login.ts")).href, range: { start: { line: 0, character: 0 } } },
      ],
    },
  }
  const promoted = await run({ scope: "src/index.ts", query: "login", zoom: 2 }, { hostContext })
  expect(promoted).toContain("R src/index.ts:3 calls login")
  expect(promoted).not.toContain("calls? login")
  const alias = join(root, "alias")
  await symlink(join(root, "src"), alias, "junction")
  const viaAlias = await run(
    { scope: "src/index.ts", query: "login", zoom: 2 },
    {
      hostContext: {
        lsp: {
          definition: async () => [
            { uri: pathToFileURL(join(alias, "login.ts")).href, range: { start: { line: 0, character: 0 } } },
          ],
        },
      },
    },
  )
  expect(viaAlias).toContain("R src/index.ts:3 calls login")
  const unrelated = await run(
    { scope: "src/index.ts", query: "login", zoom: 2 },
    {
      hostContext: {
        lsp: {
          definition: async () => [
            { uri: pathToFileURL(join(root, "lib/helper.ts")).href, range: { start: { line: 0, character: 0 } } },
          ],
        },
      },
    },
  )
  expect(unrelated).toContain("H src/index.ts:3 calls? login")

  const throwing = await run(
    { scope: "src/index.ts", query: "login", zoom: 2 },
    {
      hostContext: {
        lsp: {
          definition: async () => {
            throw new Error("boom")
          },
        },
      },
    },
  )
  expect(throwing).toContain("H src/index.ts:3 calls? login")

  const empty = await run(
    { scope: "src/index.ts", query: "login", zoom: 2 },
    {
      hostContext: { lsp: { definition: async () => [] } },
    },
  )
  expect(empty).toContain("H src/index.ts:3 calls? login")

  const slow = await run(
    { scope: "src/index.ts", query: "login", zoom: 2 },
    {
      hostContext: {
        lsp: {
          definition: async () => new Promise((resolve) => setTimeout(() => resolve([{ uri: "x" }]), 300)),
        },
      },
    },
  )
  expect(slow).toContain("H src/index.ts:3 calls? login")

  let deniedOnce = false
  const denied = await map(
    root,
    { scope: "src/index.ts", query: "login", zoom: 2 },
    async (action) => {
      if (action === "read" && deniedOnce) throw new Error("denied")
      if (action === "read") deniedOnce = true
    },
    AbortSignal.timeout(5000),
    { hostContext },
  )
  expect(denied).toContain("H src/index.ts:3 calls? login")
})

test("co-change ranking surfaces files frequently edited together in git log and falls back safely", async () => {
  const noGit = await run({ scope: "src/login.ts", query: "login", cochange: true })
  expect(noGit).toContain("STOP ")

  await git(root, ["init"])
  await git(root, ["config", "user.email", "test@example.com"])
  await git(root, ["config", "user.name", "Test"])
  await writeFile(join(root, "src/audit.ts"), "export function recordAudit() {}\n")
  await writeFile(join(root, "src/other.ts"), "export function unrelated() {}\n")
  await git(root, ["add", "."])
  await git(root, ["commit", "-m", "initial"])

  for (let i = 1; i <= 2; i++) {
    await writeFile(
      join(root, "src/login.ts"),
      `export function login(user: string): boolean {\n  return user.length >= ${i}\n}\n`,
    )
    await writeFile(join(root, "src/audit.ts"), `export function recordAudit() { return ${i} }\n`)
    await git(root, ["add", "src/login.ts", "src/audit.ts"])
    await git(root, ["commit", "-m", `pair ${i}`])
  }

  const co = await run({ scope: "src/login.ts", query: "login", cochange: true })
  expect(co).toContain("src/audit.ts:1 co-changed 3x")
  expect(co.indexOf("src/audit.ts")).toBeLessThan(co.indexOf("src/other.ts"))

  const related = await run({ scope: "src/login.ts", query: "login", intent: "related" })
  expect(related).toContain("src/audit.ts")
})

test("persistent map cache is opt-in, stores metadata only, invalidates on edit, and survives corruption or symlinks", async () => {
  await run({ scope: "src/login.ts", query: "login" })
  const cachePath = join(root, ".carto-cache.json")
  expect(await lstat(cachePath).catch(() => undefined)).toBeUndefined()

  await writeFile(
    join(root, ".carto.json"),
    JSON.stringify({
      cache: { enabled: true, persistent: true, maxEntries: 32, maxAgeMs: 60_000 },
    }),
  )
  const first = await run({ scope: "src/login.ts", query: "login" })
  expect(first).toContain("H src/login.ts:1 function login")
  const rawCache = await readFile(cachePath, "utf8")
  const parsed = JSON.parse(rawCache)
  expect(parsed.version).toBe(PERSISTENT_CACHE_VERSION)
  expect(rawCache).not.toContain("never-persist")

  sessionFileCache.clear()
  sessionStampStore.clear()
  const reloaded = await run({ scope: "src/login.ts", query: "login" })
  expect(reloaded).toContain("H src/login.ts:1 function login")

  await writeFile(join(root, "src/login.ts"), "export function loginRenamed() {}\n")
  const invalidated = await run({ scope: "src/login.ts", query: "login" })
  expect(invalidated).toContain("loginRenamed")
  expect(invalidated).not.toContain("function login\n")

  await writeFile(cachePath, "{corrupt json")
  const corruptFallback = await run({ scope: "src/login.ts", query: "login" })
  expect(corruptFallback).toContain("loginRenamed")

  await writeFile(cachePath, JSON.stringify({ version: 999, updatedAt: Date.now(), entries: {} }))
  const versionFallback = await run({ scope: "src/login.ts", query: "login" })
  expect(versionFallback).toContain("loginRenamed")

  const realCacheDir = join(root, "real-cache")
  await mkdir(realCacheDir)
  const linkCacheDir = join(root, "link-cache")
  await symlink(realCacheDir, linkCacheDir, "junction")
  const symlinkFallback = await run({ scope: "src/login.ts", query: "login" }, { cacheDir: linkCacheDir })
  expect(symlinkFallback).toContain("loginRenamed")
  expect(await lstat(join(realCacheDir, "carto-cache.json")).catch(() => undefined)).toBeUndefined()
})
