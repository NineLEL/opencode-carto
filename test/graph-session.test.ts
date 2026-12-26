import { test, expect } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

test("event handlers, traces, references and cycles reuse checked records across intents", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-bot-"))
  try {
    const put = (name: string, text: string) => writeFile(join(root, name + ".ts"), text)
    await put("lyrics", "import {startSyncedLyrics} from './music'\nexport function execute(){startSyncedLyrics()}")
    await put("music", "import './lyrics'\nexport function startSyncedLyrics(){}")
    await put(
      "messageCreate",
      "class WordForgeManager {static play(){}}\nexport function execute(){WordForgeManager.play()}",
    )
    const groups: string[][] = []
    const run = async (query: string, extra: Partial<Query> = {}, session = "bot") =>
      JSON.parse(
        await map(
          root,
          { query, format: "json", bytes: 2048, stats: true, ...extra },
          async () => {},
          AbortSignal.timeout(10000),
          {
            session,
            checkMany: async (_, paths) => {
              groups.push(paths)
            },
          },
        ),
      )
    expect((await run("Who calls startSyncedLyrics?")).hits[0].symbol).toBe("execute")
    expect(groups.some((g) => g.length > 1)).toBe(true)
    for (const query of [
      "How does the lyrics command reach startSyncedLyrics?",
      "References to startSyncedLyrics",
      "Find dependency cycles",
    ]) {
      const result = await run(query)
      expect(result.hits.length).toBeGreaterThan(0)
      expect(result.coverage.diagnostics.graph_hits).toBe(3)
    }
    const route = await run("How does messageCreate reach WordForgeManager?")
    expect(route.hits[0]).toMatchObject({ conf: "H", target: "messageCreate.ts:WordForgeManager.play" })
    expect((await run("Who calls startSyncedLyrics?", {}, "other")).coverage.diagnostics.graph_hits).toBeUndefined()
    await put("lyrics", "export function execute(){}")
    expect((await run("Who calls startSyncedLyrics?")).hits).toEqual([])
    expect((await run("Find dependency cycles")).hits).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
