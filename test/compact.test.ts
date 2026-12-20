import { expect, test } from "bun:test"
import { compactRows } from "../src/budget"

test("compact only when the header pays for itself in UTF-8 bytes", () => {
  for (const dir of ["src/", "目录甲/", "nested/long/path/"]) {
    for (let count = 2; count <= 10; count++) {
      const rows = Array.from({ length: count }, (_, i) => `D ${dir}${i}.ts:1`)
      const result = compactRows(rows)
      const candidate = [`@ ${dir}`, ...rows.map((r) => r.replace(dir, "./"))]
      const size = (lines: string[]) => Buffer.byteLength(lines.join("\n"))
      expect(result).toEqual(size(candidate) < size(rows) ? candidate : rows)
    }
  }
})
