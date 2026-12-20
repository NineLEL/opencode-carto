import { expect, test } from "bun:test"
import { analyze } from "../src/graph"
import { parseTypeScript } from "../src/syntax"

function targets(code: string) {
  const base = parseTypeScript("base.ts", "export default class Base { run() {} static start() {} }").graph
  const main = parseTypeScript("main.ts", `import Parent from './base'; ${code}`).graph
  main.imports[0].target = base.file
  return analyze([base, main], "callees", (name) => name === "Child.go", 1, new Set(), false)
    .map((hit) => hit.target)
    .sort()
}

test("this and super follow imported base methods", () => {
  expect(targets("class Child extends Parent { go() { this.run(); super.run() } }")).toEqual([
    "base.ts:Base.run",
    "base.ts:Base.run",
  ])
})

test("this selects the override while super selects the parent", () => {
  expect(targets("class Child extends Parent { run() {} go() { this.run(); super.run() } }")).toEqual([
    "base.ts:Base.run",
    "main.ts:Child.run",
  ])
})

test("static access through an imported alias excludes instance methods", () => {
  expect(targets("class Child { go() { Parent.start(); Parent.run() } }")).toEqual(["base.ts:Base.start"])
})

test("cyclic inheritance terminates when the method is absent", () => {
  expect(targets("class Child extends Other { go() { this.missing() } } class Other extends Child {}")).toEqual([])
})
