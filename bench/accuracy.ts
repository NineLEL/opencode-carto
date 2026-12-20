import { map } from "../src/map"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = await mkdtemp(join(tmpdir(), "carto-accuracy-"))
try {
  await writeFile(join(root, "api.ts"), "export function target<T>() {}")
  await writeFile(join(root, "barrel.ts"), "export { target as via } from './api'")
  const examples: [string, string, boolean][] = [
    ["import {target} from './api'", "target()", true],
    ["import {target as t} from './api'", "t<string>()", true],
    ["import {via} from './barrel'", "via?.()", true],
    ["import * as api from './api'", "api.target()", true],
    ["import {target} from './api'", "const f=({x}): void => target()", true],
    ["import {target} from './api'", "function run(target:Function){ target() }", false],
    ["import {target} from './api'", "register(target)", false],
    ["import {target} from './api'", "const msg = 'target()'", false],
    ["function target() {}", "target()", false],
    ["import {target} from './api'", "other.target()", false],
  ]
  // Cross lexical scopes with invocation forms. Each file has one scored line.
  for (const [header, name] of [
    ["import {target} from './api'", "target"],
    ["import {target as t} from './api'", "t"],
    ["import {via} from './barrel'", "via"],
    ["import {via as alias} from './barrel'", "alias"],
  ]) {
    for (const expr of [name, `(${name})`, `${name}!`, `(${name} as Function)`, `(${name} satisfies Function)`]) {
      for (const call of [`${expr}()`, `${expr}?.()`]) {
        examples.push(
          [header, `function run() { ${call} }`, true],
          [header, `const run = () => ${call}`, true],
          [header, `function skip(${name}: Function) { ${call} }`, false],
          [header, `const text = '${call}'`, false],
          [header, `// ${call}`, false],
        )
      }
    }
  }
  const expected = new Set<string>()
  for (const [i, [header, code, hit]] of examples.entries()) {
    const file = `case${i}.ts`
    await writeFile(join(root, file), `${header}\n${code}`)
    if (hit) expected.add(file + ":2")
  }
  const actual: string[] = []
  let cursor: string | undefined
  for (let i = 0; i < examples.length * 2; i++) {
    const raw = await map(
      root,
      {
        query: "target",
        match: "exact",
        intent: "callers",
        targetFile: "api.ts",
        format: "json",
        bytes: 512,
        steps: 32,
        cursor,
      },
      async () => {},
      AbortSignal.timeout(10000),
    )
    const page = JSON.parse(raw)
    if (!["complete", "steps", "output"].includes(page.stop)) throw Error(raw)
    for (const h of page.hits) {
      if (h.conf !== "R") throw Error(raw)
      actual.push(`${h.file}:${h.line}`)
    }
    cursor = page.cursor
    if (!cursor) {
      if (page.stop !== "complete") throw Error(raw)
      break
    }
  }
  const tp = new Set(actual.filter((x) => expected.has(x))).size
  console.log({
    examples: examples.length,
    expected: expected.size,
    actual: actual.length,
    precision: tp / actual.length,
    recall: tp / expected.size,
  })
  if (cursor || tp !== actual.length || tp !== expected.size) throw Error("call-site fixture mismatch")
} finally {
  await rm(root, { recursive: true, force: true })
}
