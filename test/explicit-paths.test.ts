import { test, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"
test("explicit path questions, module shorthand, and cycle reports survive paging", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-explicit-"))
  try {
    await Bun.write(
      join(root, "src/index.ts"),
      "import {startSyncedLyrics} from './music.js'\nexport function execute(){startSyncedLyrics()}",
    )
    await Bun.write(join(root, "src/music.ts"), "export function startSyncedLyrics(){}")
    const run = async (q: Query) =>
      JSON.parse(await map(root, { format: "json", bytes: 2048, ...q }, async () => {}, AbortSignal.timeout(10000)))
    for (const query of ["Who calls startSyncedLyrics?", "How does execute reach startSyncedLyrics?", "execute"]) {
      const q = { intent: "path", query, to: "startSyncedLyrics" } as const
      let page = await run({ ...q, steps: 1 })
      for (let i = 0; page.cursor && i < 8; i++) page = await run({ query, cursor: page.cursor })
      expect(page.hits[0]).toMatchObject({ file: "src/index.ts", target: "src/music.ts:startSyncedLyrics", conf: "R" })
    }
    expect((await run({ intent: "module-path", query: "src/index.ts → music" })).hits[0].target).toBe("src/music.ts")
    const cycles = { intent: "cycles", query: "circular dependencies" } as const
    expect((await run(cycles)).hint).toContain("1 local value edges")
    await Bun.write(join(root, "src/music.ts"), "import './index'\nexport function startSyncedLyrics(){}")
    expect((await run(cycles)).hits[0].kind).toBe("cycle")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
