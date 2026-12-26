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

test("normalizes usages and trace questions, resolves injected receivers, filters tests by default, and supports from/grouping/architecture", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-oneshot-"))
  try {
    await put(
      root,
      "src/types/discord.d.ts",
      [
        "import type { WordForgeManager } from '../lib/wordForge/WordForgeManager.js'",
        "declare module 'discord.js' {",
        "  interface Client {",
        "    wordForge?: WordForgeManager",
        "  }",
        "}",
      ].join("\n"),
    )
    await put(
      root,
      "src/lib/wordForge/WordForgeManager.ts",
      "export class WordForgeManager {\n  handleWordForgeMessage(msg: string) { return msg }\n}",
    )
    await put(
      root,
      "src/events/messageCreate.ts",
      [
        "import type { Client } from 'discord.js'",
        "export async function execute(msg: string, client: Client) {",
        "  await client.wordForge?.handleWordForgeMessage(msg)",
        "}",
      ].join("\n"),
    )
    await put(
      root,
      "src/events/untypedMessage.ts",
      [
        "export async function execute(message: any) {",
        "  await message.client.wordForge?.handleWordForgeMessage(message)",
        "}",
      ].join("\n"),
    )
    await put(
      root,
      "src/lib/starboard/embed.ts",
      "export function buildStarboardEmbed() { return 1 }\nexport function helper() { return 2 }",
    )
    await put(
      root,
      "src/commands/fun/autocomplete.ts",
      "const focused = 'x'\nconst used = focused\nexport function autocomplete() { return used }",
    )
    await put(
      root,
      "src/commands/starboard.ts",
      [
        "import { buildStarboardEmbed } from '../lib/starboard/embed.js'",
        "import { helper } from '../lib/starboard/embed.js'",
        "export function postStarboard() { return buildStarboardEmbed() + helper() }",
      ].join("\n"),
    )
    await put(
      root,
      "test/starboard.test.ts",
      [
        "import { buildStarboardEmbed } from '../src/lib/starboard/embed.js'",
        "export function t1() { buildStarboardEmbed() }",
        "export function t2() { buildStarboardEmbed() }",
      ].join("\n"),
    )
    await put(root, "src/index.ts", "import './events/messageCreate.js'\nimport './commands/starboard.js'")

    const run = async (q: Query) =>
      JSON.parse(
        await map(
          root,
          { format: "json", bytes: 4096, stats: true, ...q },
          async () => {},
          AbortSignal.timeout(10000),
          {
            session: "oneshot",
            defaultIncludeTests: false,
          },
        ),
      )

    // 1. usages with plain question + explicit intent must NOT match unrelated `used` / `focused`
    const usages = await run({ query: "Where is buildStarboardEmbed used?", intent: "usages" })
    expect(usages.stop).toBe("complete")
    expect(usages.hits.every((h: { file: string }) => !h.file.includes("autocomplete.ts"))).toBe(true)
    expect(usages.hits.some((h: { file: string }) => h.file === "src/commands/starboard.ts")).toBe(true)
    expect(usages.excludedTests).toBeGreaterThan(0)

    // 2. test exclusion by default with includeTests opt-in
    const prodCallers = await run({ query: "Who calls buildStarboardEmbed?" })
    expect(prodCallers.hits).toHaveLength(1)
    expect(prodCallers.hits[0].file).toBe("src/commands/starboard.ts")
    expect(prodCallers.excludedTests).toBe(2)

    const allCallers = await run({ query: "Who calls buildStarboardEmbed?", includeTests: true })
    expect(allCallers.hits).toHaveLength(3)
    expect(allCallers.hits[0].file).toBe("src/commands/starboard.ts")

    // 3a. Typed injected receiver via `declare module 'discord.js'` resolves in path (and trace auto-routes to path)
    const typedRoute = await run({ query: "How does messageCreate reach WordForgeManager?", intent: "trace" })
    expect(typedRoute.stop).toBe("complete")
    expect(typedRoute.routed).toBe("path")
    expect(typedRoute.hits[0]).toMatchObject({
      file: "src/events/messageCreate.ts",
      symbol: "execute",
      target: "src/lib/wordForge/WordForgeManager.ts:WordForgeManager.handleWordForgeMessage",
      conf: "H",
    })

    // 3b. Untyped injected receiver emits dynamic receiver candidate instead of flat no_matches
    const dynRoute = await run({ query: "untypedMessage → WordForgeManager" })
    expect(dynRoute.stop).toBe("complete")
    expect(dynRoute.routed).toBe("path")
    expect(dynRoute.hits[0]).toMatchObject({
      file: "src/events/untypedMessage.ts",
      symbol: "execute",
      target: "src/lib/wordForge/WordForgeManager.ts:WordForgeManager.handleWordForgeMessage",
      conf: "H",
    })
    expect(dynRoute.hits[0].detail).toContain("dynamic receiver message.client.wordForge")

    // 4. Explicit from + toFile for module-path
    const fromMod = await run({
      intent: "module-path",
      from: "src/index.ts",
      toFile: "src/lib/starboard/embed.ts",
      query: "*",
    })
    expect(fromMod.stop).toBe("complete")
    expect(fromMod.hits.map((h: { target: string }) => h.target)).toEqual([
      "src/commands/starboard.ts",
      "src/lib/starboard/embed.ts",
    ])

    // 5. dependents groups duplicate imports from the same file with line numbers
    const importers = await run({ query: "Who imports src/lib/starboard/embed.ts?" })
    expect(importers.stop).toBe("complete")
    expect(importers.hits).toHaveLength(1)
    expect(importers.hits[0].file).toBe("src/commands/starboard.ts")
    expect(importers.hits[0].detail).toContain("lines 1, 2")

    // 6. architecture includes subsystem map
    const arch = await run({ query: "*", intent: "architecture" })
    expect(
      arch.hits.some((h: { kind: string; file: string }) => h.kind === "subsystem" && h.file === "src/events"),
    ).toBe(true)
    expect(
      arch.hits.some((h: { kind: string; file: string }) => h.kind === "subsystem" && h.file === "src/commands"),
    ).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("multi-file impact skips bogus truncated-file hits and health uses generous test-filtered summary budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-impact-health-"))
  try {
    await put(
      root,
      "src/events/messageCreate.ts",
      "export function handleMessageCreate(msg: unknown) { return Boolean(msg) }\n",
    )
    // Large (>128KB) unrelated frontend bundle must be scanned cleanly without returning a bogus truncated hit
    await put(root, "src/dashboard/public/js/dashboard.js", "// ui bundle\n".repeat(15000) + "export const ui = 1\n")
    // Huge (>1MB) unrelated bundle must also never appear as a bogus impact hit
    await put(root, "src/dashboard/public/js/vendor.js", "// vendor\n".repeat(120000) + "export const v = 1\n")
    // 32 small production modules + 10 test modules to verify health excludes tests and fits in one shot
    for (let i = 0; i < 32; i++) {
      await put(root, `src/lib/mod${String(i).padStart(2, "0")}.ts`, `export function fn${i}() { return ${i} }\n`)
    }
    for (let i = 0; i < 10; i++) {
      await put(root, `tests/mod${String(i).padStart(2, "0")}.test.ts`, `export function t${i}() { return ${i} }\n`)
    }

    const pluginOpts = {
      session: "impact-health",
      readOnly: true,
      defaultBytes: 2048,
      defaultJsonBytes: 4096,
      defaultIncludeTests: false,
    }
    const impactOut = await map(
      root,
      { query: "handleMessageCreate", intent: "impact" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(impactOut).not.toContain("dashboard.js:1 truncated")
    expect(impactOut).not.toContain("vendor.js:1 truncated")
    expect(impactOut).toContain("No static matches; large file(s) exceeded scan window")

    // Remove the >1MB vendor bundle so missing-symbol hints and resolved impact labels can be checked cleanly
    await rm(join(root, "src/dashboard/public/js/vendor.js"))
    const missingImpact = await map(
      root,
      { query: "missingMessageCreate", intent: "impact" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(missingImpact).toContain("STOP no_matches")
    expect(missingImpact).toContain("Symbol 'missingMessageCreate' not found")
    expect(missingImpact).toContain("src/events/messageCreate.ts")

    // Resolved impact calls use R confidence + exact calls/tests labels and honor explicit includeTests:false
    await put(
      root,
      "src/lib/starboard/embed.ts",
      "export function buildStarboardEmbed() { return { title: 'star' } }\n",
    )
    await put(
      root,
      "src/lib/starboard/StarboardManager.ts",
      "import { buildStarboardEmbed } from './embed.js'\nexport function post() { return buildStarboardEmbed() }\n",
    )
    await put(
      root,
      "tests/starboard.test.ts",
      "import { buildStarboardEmbed } from '../src/lib/starboard/embed.js'\nexport function check() { return buildStarboardEmbed() }\n",
    )
    const impactDefault = await map(
      root,
      { query: "buildStarboardEmbed", intent: "impact" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(impactDefault).toContain("R src/lib/starboard/StarboardManager.ts:2 calls buildStarboardEmbed")
    expect(impactDefault).not.toContain("tests/starboard.test.ts")
    expect(impactDefault).toContain("test site")
    expect(impactDefault).toContain("excluded")

    const impactWithTests = await map(
      root,
      { query: "buildStarboardEmbed", intent: "impact", includeTests: true },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(impactWithTests).toContain("R src/lib/starboard/StarboardManager.ts:2 calls buildStarboardEmbed")
    expect(impactWithTests).toContain("R tests/starboard.test.ts:2 tests buildStarboardEmbed")

    const healthOut = await map(
      root,
      { query: "*", intent: "health" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(healthOut).toContain("STOP complete")
    expect(healthOut).not.toContain("NEXT ")
    expect(healthOut).not.toContain("tests/mod00.test.ts")
    expect(healthOut).toContain("11 test sites excluded")
    expect(healthOut).toContain("mod31.ts")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("self-named listing intents walk the full graph and intent no_matches hints are actionable", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-self-list-"))
  try {
    await put(root, "src/index.ts", "import './lib/core.js'\nexport class App {}\n")
    await put(root, "src/lib/core.ts", "export function run(x: number) { return x + 1 }\n")
    await put(root, "src/tools/diagram.ts", "export const draw = () => 'svg'\n")
    await put(root, "tests/big.test.ts", "// test\n".repeat(6000) + "export const t = 1\n")
    const pluginOpts = {
      session: "self-list",
      readOnly: true,
      defaultBytes: 2048,
      defaultJsonBytes: 4096,
      defaultIncludeTests: false,
    }

    const diagram = await map(
      root,
      { intent: "diagram", query: "diagram" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(diagram).toContain('"src/index.ts" -> "src/lib/core.ts";')

    const modules = await map(
      root,
      { intent: "modules", query: "modules" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(modules).toContain("src/index.ts")
    expect(modules).toContain("src/lib/core.ts")

    const arch = await map(
      root,
      { intent: "architecture", query: "architecture" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(arch).not.toContain("truncated >32KB")
    expect(arch).not.toContain("tests/big.test.ts")

    const impl = await map(
      root,
      { intent: "implementations", query: "App" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(impl).toContain("STOP no_matches")
    expect(impl).not.toContain("match:'prefix'")
    expect(impl).toContain("implementations")

    const hier = await map(
      root,
      { intent: "hierarchy", query: "run" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(hier).toContain("STOP no_matches")
    expect(hier).not.toContain("match:'prefix'")
    expect(hier).toContain("hierarchy")

    const flow = await map(
      root,
      { intent: "flow", query: "run" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(flow).toContain("STOP no_matches")
    expect(flow).not.toContain("match:'prefix'")
    expect(flow).toContain("value flow")

    // flow without explicit expression traces parameter data flow automatically
    await put(
      root,
      "src/lib/lyrics.ts",
      "export function send(v: string) { return v }\nexport function startSyncedLyrics(track: string) { const clean = track; return send(clean) }\n",
    )
    const flowHit = await map(
      root,
      { intent: "flow", query: "startSyncedLyrics" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(flowHit).toContain("STOP complete")
    expect(flowHit).toContain("assigned to")
    expect(flowHit).toContain("passed to")

    // routes detects member/named receivers (this.app.get, apiRouter.post) and scans past react hooks
    await put(root, "src/a-hook.ts", "export function useHaptics() { return true }\n")
    await put(
      root,
      "src/z-server.ts",
      "export function register(apiRouter: any) { apiRouter.get('/api/health', () => {}) }\n",
    )
    const routes = await map(
      root,
      { intent: "routes", query: "routes" },
      async () => {},
      AbortSignal.timeout(10000),
      pluginOpts,
    )
    expect(routes).toContain("route GET /api/health")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("file-path normalization, Elysia routes, exact-first usages, auto preset, error codes, and explain plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-eval-fixes-"))
  try {
    await put(root, "src/lib/rules.ts", "export const MAX_ROUNDS = 5\n")
    await put(
      root,
      "src/lib/wordForge/WordForgeManager.ts",
      "import { MAX_ROUNDS } from '../rules.js'\nexport class WordForgeManager { key() { return 'k' } start() { return this.key() + MAX_ROUNDS } }\n",
    )
    await put(
      root,
      "src/bootstrap/gameManagers.ts",
      "import { WordForgeManager } from '../lib/wordForge/WordForgeManager.js'\nexport const wf = new WordForgeManager()\n",
    )
    await put(root, "src/utils/music_lyrics.ts", "export function startSyncedLyrics(queue: string) { return queue }\n")
    await put(
      root,
      "src/commands/music/lyrics.ts",
      "import { startSyncedLyrics } from '../../utils/music_lyrics.js'\nexport function execute() { return startSyncedLyrics('q') }\n",
    )
    await put(
      root,
      "tests/music-lyrics.test.ts",
      "import { startSyncedLyrics } from '../src/utils/music_lyrics.js'\nexport function testLyrics() { return startSyncedLyrics('t') }\n",
    )
    await put(root, "tests/chatbot.test.ts", "export function testChat() { return 'chat' }\n")
    await put(
      root,
      "src/lib/starboard/embed.ts",
      "export interface BuildStarboardEmbedInput { title: string }\nexport function buildStarboardEmbed(i: BuildStarboardEmbedInput) { return i.title }\n",
    )
    await put(
      root,
      "src/lib/starboard/StarboardManager.ts",
      "import { buildStarboardEmbed, type BuildStarboardEmbedInput } from './embed.js'\nexport function run(x: BuildStarboardEmbedInput) { return buildStarboardEmbed(x) }\n",
    )
    await put(
      root,
      "src/dashboard/routes/api/auth.ts",
      [
        "export const authRoutes = new Elysia({ prefix: '/api/auth' })",
        "  .get('/login', () => 'ok')",
        "  .post('/logout', () => 'bye')",
        "  .group('/admin', (app: any) => app.patch('/users/:id', () => 'patched'))",
      ].join("\n") + "\n",
    )
    await put(root, "src/dashboard/useHaptics.ts", "export function useHaptics() { return true }\n")
    await put(
      root,
      "src/lib/guildLookup.ts",
      "export const GUILD_LOOKUP_BUSY = 'GUILD_LOOKUP_BUSY'\nexport function lookup() { return { code: GUILD_LOOKUP_BUSY } }\n",
    )
    await put(root, "src/dashboard/big.js", "// filler\n".repeat(4500) + "export const big = 1\n")
    // Add extra modules so default 24-step preset would stall without auto graph expansion
    for (let i = 0; i < 30; i++) {
      await put(root, `src/extra/m${String(i).padStart(2, "0")}.ts`, `export const m${i} = ${i}\n`)
    }

    const pluginOpts = {
      session: "eval-fixes",
      readOnly: true,
      defaultBytes: 2048,
      defaultJsonBytes: 4096,
      defaultIncludeTests: false,
    }

    // P0: file-path query on tests narrows to that file's tests, never unrelated chatbot tests
    const testsOut = await map(
      root,
      { query: "src/utils/music_lyrics.ts", intent: "tests" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(testsOut).toContain("tests/music-lyrics.test.ts")
    expect(testsOut).not.toContain("tests/chatbot.test.ts")

    // P0: file-path query on dependents returns only incoming importers, never outgoing imports or internal calls
    const depsOut = await map(
      root,
      { query: "src/lib/wordForge/WordForgeManager.ts", intent: "dependents" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(depsOut).toContain("src/bootstrap/gameManagers.ts")
    expect(depsOut).not.toContain("src/lib/rules.ts")
    expect(depsOut).not.toContain("WordForgeManager.ts:2")

    // P0: missing file-path root fails fast instead of broadening repo-wide
    const missingRoot = await map(
      root,
      { query: "src/does/not/exist.ts", intent: "dependents" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(missingRoot).toContain("STOP no_matches")
    expect(missingRoot).toContain("not found in scanned files")

    // P1: Elysia fluent chained routes extracted with prefixes and ranked above React hooks, including NL "Show routes"
    const routesOut = await map(
      root,
      { query: "Show routes", intent: "routes", scope: "src/dashboard" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(routesOut).toContain("route GET /api/auth/login")
    expect(routesOut).toContain("route POST /api/auth/logout")
    expect(routesOut).toContain("route PATCH /api/auth/admin/users/:id")
    const routeIdx = routesOut.indexOf("route GET /api/auth/login")
    const hookIdx = routesOut.indexOf("react hook useHaptics")
    if (hookIdx >= 0) expect(routeIdx).toBeLessThan(hookIdx)

    // P2: NL "Show repository layout" with explicit architecture intent resolves on first pass
    const archNl = await map(
      root,
      { query: "Show repository layout", intent: "architecture" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(archNl).toContain("subsystem")

    // P1: exact-first usages excludes prefix-matched BuildStarboardEmbedInput
    const usagesOut = await map(
      root,
      { query: "buildStarboardEmbed", intent: "usages" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(usagesOut).toContain("buildStarboardEmbed")
    expect(usagesOut).not.toContain("BuildStarboardEmbedInput")

    // P1: explicit presets (tiny, quick, normal, auto) all resolve callers in 1 call without graph pending
    for (const preset of ["tiny", "quick", "normal", "auto"] as const) {
      const presetCallers = await map(
        root,
        { query: "startSyncedLyrics", intent: "callers", preset },
        async () => {},
        AbortSignal.timeout(15000),
        pluginOpts,
      )
      expect(presetCallers).toContain("src/commands/music/lyrics.ts")
      expect(presetCallers).not.toContain("graph pending")
    }

    // P1: singular test intent expands search and finds startSyncedLyrics in 1 call
    const testSingular = await map(
      root,
      { query: "startSyncedLyrics", intent: "test" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(testSingular).toContain("startSyncedLyrics")

    // P1: error intent finds error codes without bogus truncated >32KB hits
    const errOut = await map(
      root,
      { query: "GUILD_LOOKUP_BUSY", intent: "error" },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(errOut).toContain("src/lib/guildLookup.ts")
    expect(errOut).toContain("GUILD_LOOKUP_BUSY")
    expect(errOut).not.toContain("truncated >32KB")

    // P2: explain:true emits structured PLAN line
    const explained = await map(
      root,
      { query: "src/lib/wordForge/WordForgeManager.ts", intent: "dependents", explain: true },
      async () => {},
      AbortSignal.timeout(15000),
      pluginOpts,
    )
    expect(explained).toContain("PLAN intent=dependents root=src/lib/wordForge/WordForgeManager.ts")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
