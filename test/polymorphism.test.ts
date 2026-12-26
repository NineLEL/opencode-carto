import { expect, test } from "bun:test"
import { analyze } from "../src/graph"
import { parseTypeScript } from "../src/syntax"

function graph(code: string) {
  const api = parseTypeScript(
    "api.ts",
    "export interface Port { save(): void } export interface Writer extends Port {}",
  ).graph
  const main = parseTypeScript("main.ts", `import type { Writer as W, Port } from './api'; ${code}`).graph
  main.imports[0].target = api.file
  return [main, api]
}

test("declared interface and runtime overrides are distinct and propagate uncertainty", () => {
  const files = graph(`function leaf() {} class A implements W { save(){ leaf() } } class B extends A { save() {} }
    class Other {save(){}} function run(p: Port){p.save()}`)
  const hits = analyze(files, "call-tree", (s) => s === "run", 2, new Set(), false)
  expect(hits.map((h) => [h.kind, h.target, h.conf])).toEqual([
    ["declared", "api.ts:Port.save", "H"],
    ["possible", "main.ts:A.save", "H"],
    ["possible", "main.ts:B.save", "H"],
    ["calls", "main.ts:leaf", "H"],
  ])
  expect(
    analyze(files, "path", (s) => s === "run", 2, new Set(), false, undefined, undefined, false, { to: "leaf" }),
  ).toEqual([])
})

test("abstract declarations link to overrides", () => {
  const files = graph(`abstract class Base { abstract save(): void } class Child extends Base { save() {} }
    function run(x: Base) { x.save() }`)
  const hits = analyze(files, "callees", (s) => s === "run", 1, new Set(), false)
  expect(hits.map((h) => h.target)).toEqual(["main.ts:Base.save", "main.ts:Child.save"])
})

test("explicit providers and typed new bindings work without implements", () => {
  const files = graph(`class Token { save(){} } class Adapter { save(){} } class Local {save(){}}
    const providers = [{provide: Token, useClass: Adapter}]; const p: Port = new Local(); function run(x:Token){x.save();p.save()}`)
  for (const name of ["Adapter.save", "Local.save"]) {
    expect(analyze(files, "callers", (s) => s === name, 1, new Set(), false)).toMatchObject([
      { kind: "possible", conf: "H", symbol: "run" },
    ])
  }
})

test("runtime expansion is capped, ordered, and excludes static names", () => {
  const files = graph(
    Array.from({ length: 12 }, (_, i) => `class C${i} implements Port {save(){}}`)
      .reverse()
      .join(" ") + ` class Z implements Port {static save(){}} function run(p:Port){p.save()}`,
  )
  const hits = analyze(files, "callees", (s) => s === "run", 1, new Set(), false)
  expect(hits).toHaveLength(9)
  expect(hits[1].target).toBe("main.ts:C0.save")
})
