import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { traverse } from "../bench/callers"
import { checkAnswers, compare, summarize } from "../bench/paired"
import { map } from "../src/map"

test("the pinned Carto workload matches both renderers", async () => {
  const dir = resolve(import.meta.dir, "../bench")
  const { root, query, scope, expected } = await Bun.file(resolve(dir, "callers.json")).json()
  for (const format of ["default", "pointer"] as const) {
    const { rows } = await traverse(map, resolve(dir, root), { query, scope, format })
    expect(rows).toEqual(expected[format])
  }
}, 30000)

test("caller workloads count UTF-8 bytes on every page and consume each cursor", async () => {
  const pages = [
    "STOP steps 64/64\nNEXT cursor=a",
    "R 例.ts:1\nSTOP output 0/64 clipped\nNEXT cursor=b",
    "R x.ts:2\nSTOP complete 0/64",
  ]
  const cursors: (string | undefined)[] = []
  const { rows, sample } = await traverse(
    async (_, input) => {
      cursors.push(input.cursor)
      return pages[cursors.length - 1]
    },
    ".",
    { query: "save", format: "pointer" },
  )
  expect(cursors).toEqual([undefined, "a", "b"])
  expect(rows).toEqual(["R 例.ts:1", "R x.ts:2"])
  expect(sample.pages).toBe(3)
  expect(sample.bytes).toBe(Buffer.byteLength(pages.join("")))
})

test("incomplete and over-budget workloads fail even with matching rows", async () => {
  for (const page of [
    "STOP partial\nNEXT cursor=a",
    "STOP steps",
    "STOP complete\nNEXT cursor=a",
    "x".repeat(2048) + "\nSTOP complete",
  ]) {
    await expect(traverse(async () => `R a.ts:1\n${page}`, ".", { query: "save", format: "default" })).rejects.toThrow()
  }
})

test("wrong, duplicate and empty answers cannot qualify for timing comparisons", () => {
  const expected = ["R a.ts:1", "R b.ts:2"]
  for (const rows of [
    [],
    [expected[0]],
    [expected[0], expected[0]],
    [expected[0], "H b.ts:2"],
    [...expected, expected[1]],
  ]) {
    expect(() => checkAnswers(rows, expected)).toThrow("Caller mismatch")
  }
  expect(() => checkAnswers(expected, expected)).not.toThrow()
})

test("paired summaries separate the cold search and take medians across five complete batches", () => {
  const batches = [1000, 1, 2, 5000, 3].map((factor) => ({
    peakRssKiB: 10 * factor,
    samples: Array.from({ length: 101 }, (_, i) => ({
      ms: (i ? 101 - i : 200) * factor,
      pages: i === 1 ? 3 : 1,
      bytes: i === 1 ? 400 * factor : 100,
    })),
  }))
  expect(summarize(batches)).toEqual({
    firstMs: 600,
    p50Ms: 151.5,
    p95Ms: 285,
    p99Ms: 297,
    peakRssKiB: 30,
    pages: 3,
    bytes: 1200,
  })
  expect(() => summarize(batches.slice(1))).toThrow("batches")
  batches[0].samples.pop()
  expect(() => summarize(batches)).toThrow("warm samples")
})

test("ten percent is inclusive and a p99 investigation is reported separately", () => {
  const metrics = (n: number) => ({ firstMs: n, p50Ms: n, p95Ms: n, p99Ms: n, peakRssKiB: n, pages: n, bytes: n })
  const edge = compare(metrics(100), { ...metrics(110), p99Ms: 111 })
  expect(edge.regressions).toEqual([])
  expect(edge.reviewP99).toBe(true)
  expect(compare(metrics(100), metrics(111)).regressions).toEqual(["firstMs", "p50Ms", "p95Ms", "peakRssKiB", "bytes"])
})
