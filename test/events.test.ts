import { expect, test } from "bun:test"
import { analyze, type GraphFile, type GraphIntent } from "../src/graph"
import { parseTypeScript } from "../src/syntax"

function hits(files: GraphFile[], intent: GraphIntent = "callers", query = "handle") {
  return analyze(files, intent, (s) => s === query, 1, new Set(), false)
}

test("registration is a reference; only a matching emit supplies a possible invocation", () => {
  const file = parseTypeScript(
    "app.ts",
    `const bus = new Bus(), other = new Bus(); function handle() {}
    function listen(){ bus.on("saved", handle) }
    function send(){ const shared = bus; shared.emit("saved") }
    function mismatch(){ other.emit("saved"); bus.emit("deleted"); bus.emit(name) }
    function shadow(bus: Bus){ bus.emit("saved") }`,
  ).graph
  expect(hits([file])).toMatchObject([{ kind: "emits", symbol: "send", line: 3, conf: "H" }])
  expect(hits([file], "references")).toMatchObject([{ kind: "registers", symbol: "listen", line: 2 }])
  expect(hits([file], "callees", "listen")).toEqual([])
  expect(hits([file], "callees", "send")).toMatchObject([{ target: "app.ts:handle", kind: "emits" }])
})

test("import aliases retain receiver and callback identity across modules", () => {
  const handler = parseTypeScript("handler.ts", "export const handle = () => {}").graph
  const listen = parseTypeScript(
    "listen.ts",
    `import { bus as b } from './bus'; import { handle as cb } from './handler'; b.once('ready', cb)`,
  ).graph
  const send = parseTypeScript("send.ts", `import {bus} from './bus'; function notify(){ bus.emit('ready') }`).graph
  listen.imports[0].target = send.imports[0].target = "bus.ts"
  listen.imports[1].target = "handler.ts"
  expect(hits([handler, listen, send])).toMatchObject([
    { file: "send.ts", symbol: "notify", target: "handler.ts:handle", conf: "H" },
  ])
})

test("shadowed callbacks, sibling emitters and reassigned values stay isolated", () => {
  const file = parseTypeScript(
    "app.ts",
    `function handle(){} function a(){ const bus = new Bus(); function handle(){} bus.addListener('x',handle); bus.emit('x') }
    function b(){ const bus = new Bus(); bus.emit('x') }
    function c(){ let bus = new Bus(); bus.on('x',handle); bus = other; bus.emit('x') }
    function d(){ subscribe(handle) }`,
  ).graph
  // Unqualified names match nested symbols by their final segment as well.
  expect(hits([file]).map((hit) => hit.target)).toEqual(["app.ts:a.handle"])
  expect(hits([file], "callers", "a.handle")).toMatchObject([{ symbol: "a", target: "app.ts:a.handle" }])
})
