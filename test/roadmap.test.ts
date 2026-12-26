import { test, expect } from "bun:test"
import { rm } from "node:fs/promises"
import { fixture, p95, sample, score, tasks } from "../bench/roadmap"

test("site labels count false positives, missed calls and duplicates", () => {
  const falseHit = { file: "api.ts", line: 3, conf: "R" }
  expect(score(tasks[0], [falseHit, falseHit])).toEqual({
    actual: ["api.ts:3"],
    missing: ["api.ts:2"],
    extra: ["api.ts:3"],
    forbidden: ["api.ts:3"],
    correct: 0,
  })
  expect(p95(Array.from({ length: 20 }, (_, i) => 20 - i))).toBe(19)
})

test("scripted caller and investigation fixture has reachable and disconnected branches", async () => {
  const root = await fixture()
  try {
    for (const task of tasks) {
      const result = await sample(root, task)
      const labels = score(task, result.hits)
      expect(result.calls).toBeGreaterThan(0)
      if (task.id === "search") expect(labels.actual).toContain("store.ts:2")
      else {
        expect(labels.missing).toEqual([])
        expect(labels.extra).toEqual([])
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
