import { expect, test } from "bun:test"
import { extractImports, matchDecl } from "../src/scan"
import { analyze, parseFile, type GraphFile } from "../src/graph"

test("Python binds each module alias and ignores commented aliases", () => {
  const imports = extractImports(["import first as a, second as b # , fake as c"], "main.py")
  expect(imports.map((item) => [item.specifier, item.bindings])).toEqual([
    ["first", [{ original: "*", local: "a" }]],
    ["second", [{ original: "*", local: "b" }]],
  ])
})

test("Python single-line grouped imports bind plain and renamed functions", () => {
  const imports = extractImports(["from api import (read, save as write, close) # fake as decoy"], "main.py")
  expect(imports[0].bindings).toEqual([
    { original: "read", local: "read" },
    { original: "save", local: "write" },
    { original: "close", local: "close" },
  ])
})

test("Python caller follows the second module alias to the correct file", () => {
  function parse(file: string, text: string): GraphFile {
    return parseFile(file, file, text.split("\n"), text, false, 16).graph
  }
  const main = parse("main.py", "import first as a, second as b\ndef run():\n    b.save()\n    # a.save()")
  for (const imp of main.imports) imp.target = `${imp.specifier}.py`
  const files = [main, parse("first.py", "def save(): pass"), parse("second.py", "def save(): pass")]
  const hits = analyze(files, "callers", (name) => name === "save", 1, new Set(), false)
  expect(hits).toMatchObject([{ file: "main.py", line: 3, target: "second.py:save", conf: "R" }])
})

for (const [file, line, kind, name, exported] of [
  ["api.rs", "pub const fn size() -> usize { 1 }", "fn", "size", true],
  ["api.rs", "unsafe fn load() {}", "fn", "load", false],
  ["api.rs", 'pub unsafe extern "C" fn start() {}', "fn", "start", true],
  ["api.rs", "const MAX: usize = 1;", "const", "MAX", false],
  ["api.go", "func(s *Store)Save() {}", "func", "Save", true],
  ["api.go", "func (s Store) load() {}", "func", "load", false],
  ["Api.java", "public static void save() {", "function", "save", true],
  ["api.kt", "suspend fun load() {", "function", "load", false],
] as const) {
  test(`${file} identifies ${line}`, () => {
    expect(matchDecl(line, line, undefined, file)).toMatchObject({ kind, name, exported })
  })
}
