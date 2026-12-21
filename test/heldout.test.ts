import { expect, test } from "bun:test"
import { scoreSites } from "../bench/heldout"

const site = { file: "app.ts", line: 2, col: 7, target: "api.ts:save" }
const negative = { ...site, col: 20 }
const other = { ...site, file: "app.mjs" }
test("held-out accuracy splits languages and counts duplicates, wrong targets, columns and heuristic results", () => {
  const hit = { ...site, conf: "R" }
  const result = scoreSites(
    [site, other],
    [negative],
    [hit, hit, { ...hit, col: 20 }, { ...other, conf: "R", target: "other.ts:save" }, { ...other, conf: "H" }],
  )
  expect(result.typescript).toEqual({ tp: 1, fp: 2, fn: 0, heuristic: 0, negative: 1 })
  expect(result.javascript).toEqual({ tp: 0, fp: 1, fn: 1, heuristic: 1, negative: 0 })
})
test("held-out labels require unique, disjoint call sites and valid coordinates", () => {
  expect(() => scoreSites([site, site], [], [])).toThrow("Duplicate positive")
  expect(() => scoreSites([site], [site], [])).toThrow("Conflicting")
  expect(() => scoreSites([], [site, site], [])).toThrow("duplicate negative")
  expect(() => scoreSites([{ ...site, col: 0 }], [], [])).toThrow()
  expect(() => scoreSites([{ ...site, file: "app.py" }], [], [])).toThrow("Unsupported")
})
