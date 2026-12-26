import { test, expect } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import manifest from "../package.json"
import { map } from "../src/map"
import { native } from "../src/native"

test("Carto package and native workspace versions agree with required navigation capabilities", () => {
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"], { encoding: "utf8" }),
  )
  const members = metadata.packages.filter((p: { name: string }) => ["carto-core", "carto-napi"].includes(p.name))
  expect(members).toHaveLength(2)
  for (const member of members) expect(member.version).toBe(manifest.version)
  expect(typeof native.relationshipFacts).toBe("function")
  expect(typeof native.conceptScores).toBe("function")
  expect(typeof native.parseFilesSlimBatch).toBe("function")
  expect(typeof native.readAndParseSlimBatch).toBe("function")
  expect(typeof native.touchCachedBatch).toBe("function")
  expect(typeof native.getCachedGraph).toBe("function")
  expect(typeof native.analyzeCachedById).toBe("function")
  expect(typeof native.ambiguityCachedById).toBe("function")
  expect(native.interpret({ query: "Investigate submit" })).toMatchObject({ intent: "context", query: "submit" })
})

test("stale pre-5.7.1 native addons degrade gracefully without throwing on graph queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-stale-native-"))
  const saved = {
    conceptScores: native.conceptScores,
    relationshipFacts: native.relationshipFacts,
    parseFilesSlimBatch: native.parseFilesSlimBatch,
    readAndParseSlimBatch: native.readAndParseSlimBatch,
    touchCachedBatch: native.touchCachedBatch,
    getCachedGraph: native.getCachedGraph,
    analyzeCachedById: native.analyzeCachedById,
    ambiguityCachedById: native.ambiguityCachedById,
    analyzeCached: native.analyzeCached,
  }
  try {
    await writeFile(join(root, "embed.ts"), "export function buildStarboardEmbed() { return 1 }\n")
    await writeFile(
      join(root, "manager.ts"),
      "import { buildStarboardEmbed } from './embed'\nexport function run() { return buildStarboardEmbed() }\n",
    )
    // Simulate a 5.7.0 native binary missing 5.7.1 exports and returning legacy GraphHit[] with non-null matcher.
    native.conceptScores = undefined
    native.relationshipFacts = undefined
    native.parseFilesSlimBatch = undefined
    native.readAndParseSlimBatch = undefined
    native.touchCachedBatch = undefined
    native.getCachedGraph = undefined
    native.analyzeCachedById = undefined
    native.ambiguityCachedById = undefined
    native.analyzeCached = ((...args: Parameters<typeof saved.analyzeCached>) => {
      if (typeof args[2] !== "function") throw new TypeError("legacy analyzeCached requires function matcher")
      const res = saved.analyzeCached(...args)
      return res && !Array.isArray(res) ? res.hits : res
    }) as typeof saved.analyzeCached

    const allow = async () => {}
    const signal = AbortSignal.timeout(10000)
    for (const q of [
      { query: "buildStarboardEmbed", intent: "callers" as const },
      { query: "buildStarboardEmbed", intent: "trace" as const },
      { query: "buildStarboardEmbed", intent: "impact" as const },
      { query: "embed", intent: "dependents" as const, zoom: 2 as const },
      { query: "run", intent: "path" as const, to: "buildStarboardEmbed" },
      { query: "manager.ts", intent: "module-path" as const, toFile: "embed.ts" },
      { query: "*", intent: "unused-exports" as const },
      { query: "*", intent: "health" as const },
      { query: "buildStarboardEmbed", intent: "context" as const },
      { query: "starboard", intent: "concept" as const },
    ]) {
      const out = await map(root, q, allow, signal, { session: "stale-native-test", readOnly: true })
      expect(out).not.toContain("is not a function")
      expect(out).toContain("STOP complete")
    }
  } finally {
    Object.assign(native, saved)
    await rm(root, { recursive: true, force: true })
  }
})
