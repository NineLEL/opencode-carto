import { test, expect } from "bun:test"
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { map, type Query } from "../src/map"

async function put(root: string, rel: string, text: string) {
  const full = join(root, rel)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, text)
}

test("resolves handler object-property execute, exported singletons, static factories, and TS ESM path aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-resilience-"))
  try {
    await put(root, "tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }))
    await put(
      root,
      "src/managers/WordForgeManager.ts",
      [
        "export class WordForgeManager {",
        "  private static instance: WordForgeManager",
        "  static getInstance(): WordForgeManager { return WordForgeManager.instance }",
        "  handleMessage(msg: string) { return msg }",
        "}",
        "export const wordForgeManager = new WordForgeManager()",
      ].join("\n"),
    )
    await put(
      root,
      "src/events/messageCreate.ts",
      [
        "import { wordForgeManager } from '@/managers/WordForgeManager.js'",
        "export default {",
        "  name: 'messageCreate',",
        "  execute: async (msg: string) => { wordForgeManager.handleMessage(msg) },",
        "}",
      ].join("\n"),
    )
    await put(
      root,
      "src/events/interactionCreate.ts",
      [
        "import { WordForgeManager } from '../managers/WordForgeManager.js'",
        "export async function run(msg: string) {",
        "  WordForgeManager.getInstance().handleMessage(msg)",
        "}",
      ].join("\n"),
    )
    await put(
      root,
      "src/index.ts",
      "import './events/messageCreate.js'\nimport './commands/music/lyrics.js'\nexport function boot(){}",
    )
    await put(
      root,
      "src/commands/music/lyrics.ts",
      "import { startSyncedLyrics } from '@/music/lyrics.js'\nexport async function execute(){ startSyncedLyrics() }",
    )
    await put(root, "src/music/lyrics.ts", "export function startSyncedLyrics(){}")
    await put(root, "src/unconnected.ts", "export const alone = 1")

    const globProbes: string[] = []
    const run = async (q: Query, session = "resilience") =>
      JSON.parse(
        await map(
          root,
          { format: "json", bytes: 2048, stats: true, ...q },
          async (action, path) => {
            if (action === "glob") globProbes.push(path)
          },
          AbortSignal.timeout(10000),
          { session },
        ),
      )

    // 1. Handler object property execute -> exported singleton instance via @/...js alias
    for (const q of [
      { intent: "path", query: "messageCreate", to: "WordForgeManager" },
      { intent: "path", query: "messageCreate → WordForgeManager" },
      { intent: "path", query: "messageCreate → WordForgeManager", to: "WordForgeManager" },
    ] as const) {
      const res = await run(q)
      expect(res.stop).toBe("complete")
      expect(res.hits[0]).toMatchObject({
        file: "src/events/messageCreate.ts",
        symbol: "execute",
        target: "src/managers/WordForgeManager.ts:WordForgeManager.handleMessage",
        conf: "H",
      })
    }

    // 2. Non-execute handler (run) -> WordForgeManager.getInstance().handleMessage()
    const singleton = await run({ intent: "path", query: "interactionCreate", to: "WordForgeManager" })
    expect(singleton.stop).toBe("complete")
    expect(singleton.hits[0]).toMatchObject({
      file: "src/events/interactionCreate.ts",
      symbol: "run",
      conf: "H",
    })
    expect(singleton.hits[0].target).toContain("src/managers/WordForgeManager.ts:WordForgeManager.")

    // 3. Explicit intent:path with caller/trace question + explicit to across cursor resumes
    const callerPath = { intent: "path", query: "Who calls startSyncedLyrics?", to: "startSyncedLyrics" } as const
    let page = await run({ ...callerPath, steps: 1 })
    for (let i = 0; page.cursor && i < 16; i++) page = await run({ ...callerPath, cursor: page.cursor })
    expect(page.stop).toBe("complete")
    expect(page.hits[0]).toMatchObject({
      file: "src/commands/music/lyrics.ts",
      symbol: "execute",
      target: "src/music/lyrics.ts:startSyncedLyrics",
      conf: "R",
    })

    const tracePath = await run({
      intent: "path",
      query: "How does the bot reach startSyncedLyrics?",
      to: "startSyncedLyrics",
    })
    expect(tracePath.stop).toBe("complete")
    expect(tracePath.hits[0]).toMatchObject({
      file: "src/commands/music/lyrics.ts",
      symbol: "execute",
    })

    // 4. module-path through TS ESM .js alias, arrow syntax, pair + full toFile, and from prefix
    for (const q of [
      { intent: "module-path", query: "src/index.ts", to: "WordForgeManager.ts" },
      { intent: "module-path", query: "src/index.ts → WordForgeManager.ts", to: "WordForgeManager.ts" },
      {
        intent: "module-path",
        query: "src/index.ts to WordForgeManager.ts",
        toFile: "src/managers/WordForgeManager.ts",
      },
      { intent: "module-path", query: "from src/index.ts", toFile: "src/managers/WordForgeManager.ts" },
    ] as const) {
      const mod = await run(q)
      expect(mod.stop).toBe("complete")
      expect(mod.hits.map((h: { target: string }) => h.target)).toEqual([
        "src/events/messageCreate.ts",
        "src/managers/WordForgeManager.ts",
      ])
    }

    const missingSrc = await run({
      intent: "module-path",
      query: "nonexistent",
      toFile: "src/managers/WordForgeManager.ts",
    })
    expect(missingSrc.stop).toBe("no_matches")
    expect(missingSrc.hint).toContain("Source module missing (nonexistent)")

    const noPath = await run({ intent: "module-path", query: "src/index.ts", to: "unconnected.ts" })
    expect(noPath.stop).toBe("no_matches")
    expect(noPath.hint).toContain("src/index.ts")
    expect(noPath.hint).toContain("src/unconnected.ts")

    // TS ESM .js imports should not probe bogus .js.ts / .js/index.ts combinations
    expect(globProbes.some((p) => p.endsWith(".js.ts") || p.endsWith(".js/index.ts"))).toBe(false)

    // 5. cycles with expanded phrasing and TS ESM alias cycle detection
    const acyclic = await run({ intent: "cycles", query: "check cycles" })
    expect(acyclic.stop).toBe("no_matches")
    expect(acyclic.hint).toContain("local value edges")
    await put(root, "src/managers/WordForgeManager.ts", "import '../index.js'\nexport class WordForgeManager {}")
    const cyclic = await run({ intent: "cycles", query: "check cycles" })
    expect(cyclic.stop).toBe("complete")
    expect(cyclic.hits[0].kind).toBe("cycle")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("cursors ignore non-eligible directory churn, catch eligible renames, batch glob checks, and merge warm graphs", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-cursor-"))
  try {
    await put(root, ".gitignore", "ignored.ts\n")
    await put(root, "src/a.ts", "import { target } from './b.js'\nexport function a() { target() }")
    await put(root, "src/b.ts", "export function target() {}")
    await put(root, "src/c.ts", "export const c = 1")
    await put(root, "src/d.ts", "export const d = 2")

    const globGroups: string[][] = []
    const run = async (q: Query, session = "cursor-merge") =>
      JSON.parse(
        await map(
          root,
          { format: "json", bytes: 2048, stats: true, ...q },
          async () => {},
          AbortSignal.timeout(10000),
          {
            session,
            checkMany: async (action, paths) => {
              if (action === "glob") globGroups.push(paths)
            },
          },
        ),
      )

    // Start a paged callers query
    const q = { query: "Who calls target?", steps: 3 } as const
    let page = await run(q)
    expect(page.stop).toBe("steps")
    expect(page.cursor).toBeTruthy()

    // Non-eligible files (logs, sqlite wal, gitignored files) changing in visited dirs must not trigger stale_cursor
    await put(root, "bot.log", "runtime log line\n")
    await put(root, "ignored.ts", "export const x = 1\n")
    await put(root, "src/temp.sqlite-wal", "wal-bytes")

    globGroups.length = 0
    for (let i = 0; page.cursor && i < 10; i++) page = await run({ query: q.query, cursor: page.cursor })
    expect(page.stop).toBe("complete")
    expect(page.hits[0]).toMatchObject({ file: "src/a.ts", symbol: "a", conf: "R" })
    expect(globGroups.some((g) => g.length > 1)).toBe(true)

    // Eligible file rename during traversal must still return stale_cursor
    const staleStart = await run({ query: "Who calls target?", steps: 3 })
    expect(staleStart.cursor).toBeTruthy()
    await rename(join(root, "src/d.ts"), join(root, "src/d-renamed.ts"))
    const staleResume = await run({ query: "Who calls target?", cursor: staleStart.cursor })
    expect(staleResume.stop).toBe("stale_cursor")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Who imports questions scan beyond 24 files on first pass and reuse warm graph records", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-importers-"))
  try {
    for (let i = 0; i < 40; i++) {
      await put(root, `src/a${String(i).padStart(2, "0")}.ts`, `export const n${i} = ${i}`)
    }
    await put(root, "src/lib/wordForge/WordForgeManager.ts", "export class WordForgeManager {}")
    await put(
      root,
      "src/zzz/bootstrap/gameManagers.ts",
      "import { WordForgeManager } from '../../lib/wordForge/WordForgeManager.js'\nexport const mgr = new WordForgeManager()",
    )
    const run = async (q: Query) =>
      JSON.parse(
        await map(
          root,
          { format: "json", bytes: 2048, stats: true, ...q },
          async () => {},
          AbortSignal.timeout(10000),
          {
            session: "importers-warm",
          },
        ),
      )
    const res = await run({ query: "Who imports src/lib/wordForge/WordForgeManager.ts?" })
    expect(res.stop).toBe("complete")
    expect(res.hits[0]).toMatchObject({
      file: "src/zzz/bootstrap/gameManagers.ts",
      target: "src/lib/wordForge/WordForgeManager.ts",
      conf: "R",
    })
    const second = await run({ query: "Who imports src/lib/wordForge/WordForgeManager.ts?" })
    expect(second.stop).toBe("complete")
    expect(second.coverage.diagnostics.graph_hits).toBeGreaterThanOrEqual(42)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
