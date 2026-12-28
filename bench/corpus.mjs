import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import plugin from "../dist/index.js"
// Independently enumerated call coordinates in the pinned sources, including homonyms.
const cases = [
  [
    "d3-array",
    "94d4541626ae3ac6c847e3d4c6e31aca1a8879b4",
    "ascendingDefined",
    "src/sort.js",
    ["src/quantile.js:44:41", "src/rank.js:13:49", "src/sort.js:14:21", "src/sort.js:20:28"],
  ],
  [
    "d3-array",
    "94d4541626ae3ac6c847e3d4c6e31aca1a8879b4",
    "flatten",
    "src/group.js",
    ["src/group.js:20:10", "src/group.js:24:10"],
  ],
  [
    "d3-shape",
    "8ec82658454750cfa29efb1e0ea514e3dd9b2297",
    "pointRadial",
    "src/pointRadial.js",
    [54, 55, 56, 57].map((n) => "src/curve/bump.js:" + n + ":18"),
  ],
  [
    "redux",
    "50b010210df25c470386f7e39a9389a4a77b3842",
    "isPlainObject",
    "src/utils/isPlainObject.ts",
    ["src/combineReducers.ts:33:8", "src/createStore.ts:272:10", "src/utils/isAction.ts:6:5"],
  ],
  ["redux", "50b010210df25c470386f7e39a9389a4a77b3842", "compose", "src/compose.ts", ["src/applyMiddleware.ts:70:16"]],
]
if (!process.argv[2]) throw Error("Pass parent of clean d3-array, d3-shape and redux checkouts")
for (const [repo, commit, query, targetFile, expected] of cases) {
  const directory = resolve(process.argv[2], repo)
  const verify = () => {
    const git = (...args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim()
    assert.equal(git("rev-parse", "HEAD"), commit)
    assert.equal(git("status", "--porcelain"), "")
  }
  verify()
  let tool
  const registration = { dispose: async () => {} }
  const cleanup = await plugin.setup({
    options: { guidance: "passive" },
    tool: {
      transform: async (cb) => {
        cb({ get: () => undefined, add: (t) => (tool = t) })
        return registration
      },
    },
    agent: { transform: async () => registration },
    location: { directory },
    session: { hook: async () => registration },
    permission: { assert: async () => {} },
  })
  try {
    const samples = []
    let first
    for (let i = 0; i <= 20; i++) {
      const start = performance.now(),
        actual = []
      let cursor,
        stop,
        pages = 0
      do {
        assert.ok(++pages <= 512)
        const { content } = await tool.execute(
          {
            query,
            targetFile,
            intent: "callers",
            match: "exact",
            scope: "src",
            format: "json",
            bytes: 4096,
            includeTests: false,
            cursor,
          },
          { sessionID: "corpus-" + query, signal: AbortSignal.timeout(60000) },
        )
        assert.ok(Buffer.byteLength(content) <= 4096)
        const page = JSON.parse(content)
        actual.push(...page.hits.map((h) => [h.file + ":" + h.line + ":" + h.col, h.target, h.conf]))
        cursor = page.cursor
        stop = page.stop
        if (cursor) assert.ok(["steps", "output"].includes(stop))
      } while (cursor)
      samples.push(performance.now() - start)
      assert.ok(["complete", "no_matches"].includes(stop))
      if (i === 0) first = actual
      else assert.deepEqual(actual, first)
    }
    const missing = new Set(expected)
    let fp = 0,
      heuristic = 0
    for (const [site, target, conf] of first) {
      if (conf === "H") {
        heuristic++
        continue
      }
      if (conf !== "R" || target !== targetFile + ":" + query || !missing.delete(site)) fp++
    }
    const firstMs = samples.shift()
    samples.sort((a, b) => a - b)
    const tp = expected.length - missing.size
    console.log(
      JSON.stringify({
        repo,
        commit,
        query,
        targetFile,
        runtime: process.versions.bun ?? process.version,
        platform: process.platform,
        arch: process.arch,
        firstMs,
        p50: (samples[9] + samples[10]) / 2,
        p95: samples[18],
        peakRssKiB: process.resourceUsage().maxRSS,
        tp,
        fp,
        fn: missing.size,
        heuristic,
        precision: tp + fp ? tp / (tp + fp) : null,
        recall: tp / expected.length,
        missing: [...missing],
        actual: first,
      }),
    )
    if (fp || missing.size) process.exitCode = 1
  } finally {
    await cleanup()
    verify()
  }
}
