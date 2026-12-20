import { expect, test } from "bun:test"
import { interpret } from "../src/questions"
import { map, type Query } from "../src/map"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

const forms: [string, Query][] = [
  ["Show references to `save`", { query: "save", intent: "references", match: "exact" }],
  ["Show the hierarchy of Base", { query: "Base", intent: "hierarchy", match: "exact" }],
  ["What is affected by my changes?", { query: "*", intent: "changed-impact" }],
  ["How does value flow through `run()`?", { query: "run", expression: "value", intent: "flow", match: "exact" }],
  [
    "Show the import path from `entry.ts` to api.ts",
    { query: "entry.ts", targetFile: "entry.ts", toFile: "api.ts", intent: "module-path" },
  ],
]

for (const [query, expected] of forms) {
  test(`${expected.intent} questions retain user options and literal overrides`, () => {
    const options = { scope: "src", depth: 5, bytes: 512 }
    expect(interpret({ query, ...options })).toEqual({ ...expected, ...options })
    for (const input of [
      { query, strict: true },
      { query, match: "exact" as const },
      { query, intent: "understand" as const },
    ])
      expect(interpret(input)).toBe(input)
  })
}

test("flow and import path inference leave conflicting or incomplete requests alone", () => {
  for (const input of [
    { query: forms[3][0], expression: "other" },
    { query: forms[4][0], targetFile: "other.ts" },
    { query: forms[4][0], toFile: "other.ts" },
    { query: forms[4][0], to: "other.ts" },
    { query: "How does obj.x flow through run?" },
    { query: "How does get() flow through run?" },
    { query: "Import path from ../entry.ts to api.ts" },
    { query: "Import path from entry.ts to /api.ts" },
  ])
    expect(interpret(input)).toBe(input)
  expect(interpret({ query: "Import path from src\\entry.ts to lib/例.ts" })).toMatchObject({
    targetFile: "src/entry.ts",
    toFile: "lib/例.ts",
  })
})

test("navigation questions return the same evidence as explicit queries across pages", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-navigation-"))
  try {
    await Promise.all([
      writeFile(join(root, "api.ts"), "export function save(value: number) { return value }\nexport class Base {}"),
      writeFile(
        join(root, "middle.ts"),
        "import { save, Base } from './api'\nexport class Child extends Base {}\nexport function run(value: number) { const copy = value; return save(copy) }\nregister(save)",
      ),
      writeFile(join(root, "entry.ts"), "import { run } from './middle'\nrun(1)"),
    ])
    async function collect(input: Query) {
      const hits = []
      let cursor: string | undefined
      for (let i = 0; i < 16; i++) {
        const page = JSON.parse(
          await map(
            root,
            cursor ? { query: input.query, cursor } : { ...input, format: "json", steps: 2, bytes: 1024 },
            async () => {},
            AbortSignal.timeout(10000),
            { readOnly: true },
          ),
        )
        hits.push(...page.hits)
        if (!page.cursor) {
          expect(page.stop).toBe("complete")
          return hits
        }
        cursor = page.cursor
      }
      throw Error("Unexpected pagination loop")
    }
    for (const [query, expected] of forms) {
      if (expected.intent === "changed-impact") continue // Requires a Git worktree.
      const actual = await collect({ query })
      expect(actual.length).toBeGreaterThan(0)
      expect(actual).toEqual(await collect(expected))
      if (expected.intent === "module-path") expect(actual).toHaveLength(2)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
