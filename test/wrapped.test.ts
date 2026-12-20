import { expect, test } from "bun:test"
import { map } from "../src/map"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("wrapped imports resolve without treating shadowed parameters as imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-wrapper-"))
  try {
    await writeFile(join(root, "api.ts"), "export function target() {}")
    await writeFile(
      join(root, "main.ts"),
      `import { target as t } from './api'
import * as api from './api'
(t)();
t!();
(t as Function)();
(t satisfies Function)();
(<Function>t)();
((api!).target)?.();
function skip(t: Function) { (t!)() }
function shadow(api: any) { (api!).target() }`,
    )
    const raw = await map(
      root,
      { query: "target", intent: "callers", targetFile: "api.ts", match: "exact", format: "json", preset: "full" },
      async () => {},
      AbortSignal.timeout(10000),
    )
    const page = JSON.parse(raw)
    expect(page.stop).toBe("complete")
    expect(page.hits.map((hit: { line: number }) => hit.line).sort()).toEqual([3, 4, 5, 6, 7, 8])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
