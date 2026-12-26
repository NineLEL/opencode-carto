import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map } from "../src/map"
import type { GraphHit } from "../src/graph"

for (const ext of ["jsx", "tsx"]) {
  test(`${ext}: connect namespace, alias and local JSX uses; exclude intrinsic tags and shadowed handlers`, async () => {
    const root = await mkdtemp(join(tmpdir(), "carto-jsx-"))
    try {
      const file = `App.${ext}`
      await writeFile(
        join(root, "ui.ts"),
        "export function Card() {}\nexport function save() {}\nexport function button() {}",
      )
      await writeFile(
        join(root, file),
        `import * as UI from './ui'
import { Card as Panel, save as submit, button } from './ui'
function Local() {}
function localSave() {}
export function App() { return <>
  <UI.Card onClick={UI.save}></UI.Card>
  <Panel onClick={submit} />
  <Local onClick={localSave} />
  <button onClick={() => submit()} />
</> }
export function Other(UI, submit) { return <button onClick={UI.save} onBlur={submit} /> }`,
      )
      const find = async (query: string, intent: "references" | "usages" | "callers" = "references") => {
        const response = await map(
          root,
          { query, intent, format: "json", match: "exact", bytes: 2048 },
          async () => {},
          AbortSignal.timeout(10000),
        )
        return JSON.parse(response)
          .hits.filter((h: GraphHit) => h.file === file && h.kind !== "imports")
          .map((h: GraphHit) => [h.line, h.kind])
      }
      expect(await find("Card", "usages")).toEqual([
        [6, "reads"],
        [7, "reads"],
      ])
      expect(await find("save")).toEqual([
        [6, "references"],
        [7, "references"],
        [9, "calls"],
      ])
      expect(await find("save", "callers")).toEqual([[9, "calls"]])
      expect(await find("button")).toEqual([])
      expect(await find("Local", "usages")).toEqual([[8, "reads"]])
      expect(await find("localSave")).toEqual([[8, "references"]])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
