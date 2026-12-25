import { expect, test } from "bun:test"
import { guidance, interpret, needsSymbol } from "../src/questions"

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

test("expanded natural-language phrasings resolve to the right intent", () => {
  const symbolCases = [
    ["find callers of save", "callers", "save"],
    ["callers of save", "callers", "save"],
    ["where is save called?", "callers", "save"],
    ["who invokes Store.save?", "callers", "Store.save"],
    ["callees of run", "callees", "run"],
    ["definition of save", "definitions", "save"],
    ["find symbol save", "definitions", "save"],
    ["locate save", "definitions", "save"],
    ["usages of save", "usages", "save"],
    ["uses of save", "usages", "save"],
    ["where is save referenced?", "usages", "save"],
    ["refs to save", "references", "save"],
    ["trace save", "trace", "save"],
    ["upstream callers of save", "trace", "save"],
    ["call tree of run", "call-tree", "run"],
    ["downstream calls from run", "call-tree", "run"],
    ["subclasses of Base", "implementations", "Base"],
    ["inheritance of Base", "hierarchy", "Base"],
    ["impact of renaming save", "impact", "save"],
    ["blast radius of save", "impact", "save"],
    ["tests calling save", "tests", "save"],
    ["who throws RangeError?", "error", "RangeError"],
  ] as const
  for (const [query, intent, symbol] of symbolCases) {
    expect(interpret({ query })).toEqual({
      query: symbol,
      intent,
      ...(intent === "error" ? {} : { match: "exact" }),
    })
  }

  expect(interpret({ query: "imports of src/api.ts" })).toEqual({
    query: "*",
    intent: "dependencies",
    scope: "src/api.ts",
  })
  expect(interpret({ query: "importers of src/api.ts" })).toEqual({
    query: "*",
    intent: "dependents",
    targetFile: "src/api.ts",
  })
  expect(interpret({ query: "exports of src/api.ts" })).toEqual({
    query: "*",
    intent: "exports",
    scope: "src/api.ts",
  })
  expect(interpret({ query: "related files for src/api.ts" })).toEqual({
    query: "*",
    intent: "related",
    targetFile: "src/api.ts",
  })

  for (const [query, intent] of [
    ["repo layout", "understand"],
    ["project structure", "understand"],
    ["api routes", "routes"],
    ["circular dependencies", "cycles"],
    ["dead code", "unused"],
    ["git changes", "changes"],
    ["changed impact", "changed-impact"],
  ] as const) {
    const out = interpret({ query })
    expect(out.intent).toBe(intent)
    expect(out.query).toBe("*")
  }

  // Single-word identifiers stay literal so symbol searches are never hijacked.
  for (const literal of ["routes", "architecture", "config", "exports", "changes", "layout"]) {
    const input = { query: literal }
    expect(interpret(input)).toBe(input)
  }

  expect(needsSymbol({ query: "where is it defined?" })).toBe(true)
  expect(needsSymbol({ query: "find callers of this" })).toBe(true)
})
