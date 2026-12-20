import { expect, test } from "bun:test"
import { peekCursor, saveCursor, takeCursor, type CursorState } from "../src/budget"

test("cursor replacement and consumption reclaim fact capacity", () => {
  function page(id: string, count: number): CursorState {
    return {
      id,
      queue: Array.from({ length: count }, () => ({ path: "a.ts", directory: false, score: 0 })),
      deferred: [],
      emitted: new Set(),
      visited: new Set(),
      usedTotal: 0,
      dirs: 0,
      files: 0,
    }
  }
  const ids = ["capacity-a", "capacity-b", "capacity-c"]
  try {
    saveCursor(page(ids[0], 300000))
    saveCursor(page(ids[0], 100000))
    saveCursor(page(ids[1], 300000))
    expect(peekCursor(ids[0])).toBeDefined()
    expect(takeCursor(ids[1])).toBeDefined()
    saveCursor(page(ids[2], 350000))
    expect(peekCursor(ids[0])).toBeDefined()
    saveCursor(page(ids[1], 100000))
    expect(peekCursor(ids[0])).toBeUndefined()
    expect(peekCursor(ids[2])).toBeDefined()
  } finally {
    ids.forEach(takeCursor)
  }
})
