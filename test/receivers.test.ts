import { expect, test } from "bun:test"
import { analyze } from "../src/graph"
import { parseTypeScript } from "../src/syntax"

function targets(code: string, owner = "run") {
  const api = parseTypeScript(
    "api.ts",
    "export class Store { save() {} static open() {} } export function make(): Store { return new Store() }",
  ).graph
  const main = parseTypeScript("main.ts", code).graph
  for (const imp of main.imports) imp.target = api.file
  return analyze([api, main], "callees", (s) => s === owner, 1, new Set(), false)
    .map((h) => h.target)
    .filter((s) => s?.includes(".save") || s?.includes(".open"))
}

test("type-only aliases, constructor properties and local aliases share an instance target", () => {
  expect(
    targets(
      `import type { Store as S } from './api'; type Alias = S
    class Client { constructor(private readonly db: Alias) {} run(x: Alias) {
      const copy = x; copy.save(); this.db.save(); this.db.open();
    } }`,
      "Client.run",
    ),
  ).toEqual(["api.ts:Store.save", "api.ts:Store.save"])
})

test("factory results follow the defining scope, including chained calls", () => {
  expect(
    targets(`import { make as build, Store as S } from './api'
    const local = (): S => new S(); class Store { save() {} }
    function run() { const x = build(); x.save(); build().save(); local().save(); }`),
  ).toEqual(Array(3).fill("api.ts:Store.save"))
})

test("ignore mutable and shadowed receivers, honor instance and static access", () => {
  expect(
    targets(`import { Store } from './api'
    function run() { const s = new Store(); s.save(); s.open(); Store.open(); Store.save();
      { const Store = {}; Store.open(); const s = {}; s.save() }
      let other = new Store(); other = unknown(); other.save(); }`),
  ).toEqual(["api.ts:Store.save", "api.ts:Store.open"])
})

test("duplicate static and instance method names preserve both identities", () => {
  const hits = targets(`class Item { static save() {} save() {} } function run(x: Item) { Item.save(); x.save() }`)
  expect(hits).toEqual(["main.ts:Item.save", expect.stringMatching(/^main.ts:Item.save@\d+$/)])
})
