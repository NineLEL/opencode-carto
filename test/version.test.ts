import { test, expect } from "bun:test"
import { execFileSync } from "node:child_process"
import manifest from "../package.json"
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
  expect(native.interpret({ query: "Investigate submit" })).toMatchObject({ intent: "context", query: "submit" })
})
