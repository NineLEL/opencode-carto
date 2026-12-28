import { test, expect } from "bun:test"
import { parseFile, analyze } from "../src/graph"
test("anonymous default function is reachable by filename through an aliased import", () => {
  const parse = (file: string, text: string) => parseFile(file, file, [], text, false, 16).graph
  const lib = parse("pointRadial.js", "export default function(x,y){return [x,y]}")
  const client = parse("client.js", "import project from './pointRadial.js'; function run(){project(1,2)}")
  client.imports[0].target = lib.file
  expect(analyze([lib, client], "callers", (n) => n === "pointRadial", 1, new Set(), false, lib.file)).toMatchObject([
    { conf: "R", target: "pointRadial.js:pointRadial", file: "client.js" },
  ])
})
