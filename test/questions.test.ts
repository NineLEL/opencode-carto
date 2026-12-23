import { expect, test } from "bun:test"
import { guidance, interpret } from "../src/questions"

for (const [query, intent, symbol] of [
  ["Who calls `save()`?", "callers", "save"],
  ["Show the call tree for run", "call-tree", "run"],
  ["Trace callers of `Store.save`", "trace", "Store.save"],
  ["Which tests call save?", "tests", "save"],
  ["What implements Storage?", "implementations", "Storage"],
  ["What does Store.save call?", "callees", "Store.save"],
  ["Where is   例 defined?", "definitions", "例"],
  ["Where is $config used?", "usages", "$config"],
  ["What breaks if I rename item?", "impact", "item"],
  ["How does session caching work?", "concept", "session caching"],
] as const) {
  test(query, () => {
    expect(interpret({ query, scope: "src", cursor: "example" })).toEqual({
      query: symbol,
      intent,
      ...(intent === "concept" ? {} : { match: "exact" }),
      scope: "src",
      cursor: "example",
    })
  })
}

test("path questions preserve both endpoint filters and symbol casing", () => {
  for (const query of [
    "How does `run()` reach Store.save?",
    "Show the path from run to `Store.save`",
    "PATH FROM run TO Store.save",
  ]) {
    const filters = { targetFile: "entry.ts", toFile: "store.ts", depth: 5 }
    expect(interpret({ query, ...filters })).toEqual({
      ...filters,
      query: "run",
      intent: "path",
      to: "Store.save",
      match: "exact",
    })
  }
})

test("ambiguous paths and conflicting explicit destinations stay literal", () => {
  for (const input of [
    { query: "How does run reach save?", to: "other" },
    { query: "Path from a or b to c" },
    { query: "Path from ../a to b" },
    { query: "How does run reach save?", strict: true },
  ])
    expect(interpret(input)).toBe(input)
})

test("literal and explicit searches keep their original meaning", () => {
  const query = "Who calls save?"
  for (const input of [
    { query, intent: "understand" as const },
    { query, strict: true },
    { query, match: "exact" as const },
    { query: "Who calls save or load?" },
    { query: "map" },
  ])
    expect(interpret(input)).toBe(input)
})

test("guidance defaults to balanced and only changes the description", () => {
  expect(guidance(undefined)).toBe(guidance("balanced"))
  expect(guidance("passive")).toStartWith("Find implementations")
  expect(guidance("preferred")).toStartWith("Start repository navigation")
})

test("guidance bounds behavior and concurrency investigations", () => {
  expect(guidance("balanced")).toContain("behavior, concurrency or cache questions")
  expect(guidance("balanced")).toContain("narrow Carto trace")
  expect(guidance("balanced")).toContain("bytes near 1024")
})
