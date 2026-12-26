import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

let root: string
const allow = async () => {}
const run = (options: Partial<Query> = {}) =>
  map(root, { query: "login", ...options }, allow, AbortSignal.timeout(5000))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-"))
  for (const dir of ["src", "test", "node_modules", ".hidden"]) await mkdir(join(root, dir))
  await writeFile(join(root, "src/login.ts"), 'export function login() {\n  const secret = "never emit"\n}\n')
  await writeFile(join(root, "src/index.ts"), "import { login } from './login'\nlogin()")
  await writeFile(join(root, "test/login.test.ts"), "login()")
  await writeFile(join(root, "node_modules/login.ts"), "function loginDependency() {}")
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("progressive resolution separates topology, definitions and potential calls", async () => {
  const layout = await run({ zoom: 0 })
  expect(layout).toContain("D src/ directory")
  expect(layout).not.toContain("function")
  const symbols = await run()
  expect(symbols).toContain("H src/login.ts:1 function login")
  expect(symbols).not.toContain("calls?")
  const calls = await run({ zoom: 2 })
  expect(calls).toContain("R src/index.ts:1 imports src/login.ts")
  expect(calls).toContain("H src/index.ts:2 calls? login")
  expect(calls).not.toMatch(/never emit|secret|node_modules|\.hidden|\{|\}/)
  expect(calls).toEqual(await run({ zoom: 2 }))
})

test("intent ranks test coordinates and scope limits traversal", async () => {
  const result = await run({ intent: "test", zoom: 2 })
  expect(result.indexOf("test/login.test.ts")).toBeLessThan(result.indexOf("src/index.ts"))
  expect(await run({ scope: "src" })).not.toContain("test/")
})

test("limits work and UTF-8 bytes including stop footer", async () => {
  for (let i = 0; i < 80; i++) await writeFile(join(root, `src/界login${i}.ts`), "function login() {}")
  expect(await run({ steps: 1 })).toContain("STOP steps 1/1")
  const text = await run({ bytes: 128, steps: 1000 })
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(128)
  expect(text).toContain("STOP steps 64/64 clipped")
  expect(text).not.toContain("�")
})

test("blocks traversal, absolute paths and symlink scopes", async () => {
  await symlink(join(root, "src"), join(root, "alias"), "junction")
  for (const scope of ["../src", "/tmp", "C:\\src", "alias", "node_modules", ".hidden"]) {
    expect(await run({ scope })).toBe("STOP invalid_scope")
  }
  expect(await run()).not.toContain("alias")
})

test("propagates permission denials and cancellation", async () => {
  await expect(
    map(
      root,
      { query: "login" },
      async (action) => {
        if (action === "read") throw new Error("denied")
      },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow("denied")
  await expect(map(root, { query: "login" }, allow, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow(
    "cancelled",
  )
})

test("reports no matches and incomplete reads", async () => {
  expect(await run({ scope: "test", query: "unrelated" })).toContain("STOP no_matches")
  await writeFile(join(root, "src/large.ts"), " ".repeat(40000) + "function loginLater() {}")
  expect(await run()).toContain("src/large.ts:1 function loginLater")
  const result = await run({ sample: "head" })
  expect(result).toContain("STOP partial")
  expect(result).toContain("src/large.ts:1 truncated >32KB")
  expect(result).not.toContain("loginLater")
})

test("caps hits per file so one noisy file cannot crowd out others", async () => {
  const many = Array.from({ length: 12 }, (_, i) => `export function loginHelper${i}() {}`).join("\n")
  await writeFile(join(root, "src/noisy.ts"), many)
  await writeFile(join(root, "src/other.ts"), "export function loginFallback() {}")
  const result = await run({ bytes: 2048 })
  expect(result).toContain("src/other.ts:1 function loginFallback")
  expect(result).toContain("src/noisy.ts")
})

test("allows scoping to a single file and surfaces manifests at zoom 0", async () => {
  await writeFile(join(root, "package.json"), '{"name":"demo"}')
  const layout = await run({ zoom: 0 })
  expect(layout).toContain("D package.json:1 manifest")
  const symbols = await run({ zoom: 1 })
  expect(symbols).not.toContain("package.json")
  const fileResult = await run({ scope: "src/login.ts" })
  expect(fileResult).toContain("H src/login.ts:1 function login")
  expect(fileResult).not.toContain("src/index.ts")
  await symlink(join(root, "src"), join(root, "alias"), "junction")
  expect(await run({ scope: "alias/login.ts" })).toBe("STOP invalid_scope")
})

test("respects .gitignore rules including negation", async () => {
  await mkdir(join(root, "ignored_dir"))
  await writeFile(join(root, "ignored_dir/login.ts"), "export function loginIgnored() {}")
  await writeFile(join(root, "src/skipGenerated.ts"), "export function loginSkip() {}")
  await writeFile(join(root, "src/keepGenerated.ts"), "export function loginKeep() {}")
  await writeFile(join(root, ".gitignore"), "ignored_dir/\n*Generated.ts\n!keepGenerated.ts\n")
  const result = await run()
  expect(result).not.toContain("ignored_dir")
  expect(result).not.toContain("skipGenerated")
  expect(result).toContain("keepGenerated")
})

test("scores token matches above substrings", async () => {
  await writeFile(join(root, "src/exact.ts"), "export function getUserId() {}")
  await writeFile(join(root, "src/substr.ts"), "export function validateInput() {}")
  const result = await run({ query: "id" })
  expect(result).toContain("getUserId")
  expect(result.indexOf("getUserId")).toBeLessThan(result.indexOf("validateInput"))
})

test("parses Go receiver methods, Go imports, class methods, and multi-call lines", async () => {
  await writeFile(
    join(root, "src/auth.go"),
    ["package auth", "import (", '  "fmt"', '  "example.com/login"', ")", "func (s *Server) HandleLogin() {}"].join(
      "\n",
    ),
  )
  await writeFile(
    join(root, "src/service.ts"),
    ["class AuthService {", "  loginUser(req: unknown) {", "    return loginFirst(loginSecond(req))", "  }", "}"].join(
      "\n",
    ),
  )
  const goOnly = await run({ query: "login", zoom: 2, ext: ["go"] })
  expect(goOnly).toContain("imports? example.com/login")
  expect(goOnly).toContain("func HandleLogin")
  expect(goOnly).not.toContain("service.ts")
  const tsCalls = await run({ scope: "src/service.ts", query: "login", zoom: 2 })
  expect(tsCalls).toContain("method loginUser")
  expect(tsCalls).toContain("calls? loginFirst")
  expect(tsCalls).toContain("calls? loginSecond")
})

test("zoom 2 and impact find initializer calls at their original columns", async () => {
  const scope = "src/config.ts"
  const lines = [
    "  const config = await loadCartoConfig(base, authorize, signal)",
    "let data = loadCartoConfig()",
    "var data2 = api.loadCartoConfig()",
    "export const read = () => wrap(loadCartoConfig())",
    "  const other = /* ignored */ loadCartoConfig()",
  ]
  await writeFile(join(root, scope), lines.join("\n"))
  for (const intent of ["understand", "impact"] as const) {
    const result = await run({ scope, query: "loadCartoConfig", zoom: 2, intent, cochange: false, format: "pointer" })
    lines.forEach((line, i) =>
      expect(result).toContain(`${scope}:${i + 1}:${line.indexOf("loadCartoConfig") + 1} loadCartoConfig`),
    )
  }
})

test("inline bodies include nested and recursive calls without matching signatures or literals", async () => {
  const scope = "src/service.ts"
  await writeFile(
    join(root, scope),
    [
      "function login(x: number) { return login(x - 1) }",
      "class Service {",
      "  loginMethod() { return loginOuter(loginInner()) }",
      "}",
      "function loginEmpty() {}",
      "const run = function loginNamed() { return loginActual() }",
      "const msg = 'loginString()' // loginComment()",
      "interface Handler { loginSignature(): void }",
      "type Callback = { loginType(): void }",
    ].join("\n"),
  )
  const result = await run({ scope, zoom: 2, bytes: 2048 })
  expect(result).toContain(":1 calls? login")
  expect(result).toContain(":3 calls? loginOuter")
  expect(result).toContain(":3 calls? loginInner")
  expect(result).toContain(":6 calls? loginActual")
  expect(result.match(/calls\?/g)).toHaveLength(4)
  expect(await run({ scope, zoom: 2, format: "pointer" })).toContain(":1:36 login")
})

test("inline calls respect Go receivers and Python parameter boundaries", async () => {
  await writeFile(join(root, "src/session.go"), "func (s *Server) loginGo() { loginStore() }")
  await writeFile(join(root, "src/session.py"), "def loginPy(user: str): return loginCheck(user)")
  const result = await run({ scope: "src", zoom: 2, ext: ["go", "py"] })
  expect(result).toContain("session.go:1 calls? loginStore")
  expect(result).toContain("session.py:1 calls? loginCheck")
  expect(result).not.toContain("calls? loginGo")
  expect(result).not.toContain("calls? loginPy")
})

test("respects nested .gitignore and skips binary files", async () => {
  await mkdir(join(root, "src/nested"))
  await writeFile(join(root, "src/nested/.gitignore"), "secret.ts\n")
  await writeFile(join(root, "src/nested/secret.ts"), "export function loginSecret() {}")
  await writeFile(join(root, "src/nested/public.ts"), "export function loginPublic() {}")
  await writeFile(join(root, "src/binary.ts"), Buffer.from([0x66, 0x00, 0x6f, 0x6f]))
  const result = await run({ query: "login" })
  expect(result).not.toContain("secret.ts")
  expect(result).toContain("public.ts")
  expect(result).not.toContain("binary.ts")
})

test("supports match modes, kind/exported filters, include/exclude globs, and signatures", async () => {
  await writeFile(
    join(root, "src/auth.ts"),
    [
      "export function authenticate(",
      "  user: string,",
      "): boolean { return true }",
      "function authenticateInternal() {}",
      "export class Authenticator {}",
      "// authenticate()",
      'const msg = "authenticate()"',
    ].join("\n"),
  )
  const exact = await run({
    query: "authenticate",
    match: "exact",
    exported: true,
    kind: ["function"],
    signatures: true,
    exclude: ["**/*.test.ts"],
  })
  expect(exact).toContain("function authenticate — export function authenticate( user: string, ): boolean")
  expect(exact).not.toContain("authenticateInternal")
  expect(exact).not.toContain("Authenticator")
  expect(exact).not.toContain("test/login.test.ts")
  const prefix = await run({ query: "auth", match: "prefix", kind: ["class"] })
  expect(prefix).toContain("class Authenticator")
  expect(prefix).not.toContain("function authenticate")
  const fuzzy = await run({ query: "athntct", match: "fuzzy", kind: ["function"], exported: true })
  expect(fuzzy).toContain("function authenticate")
  const callsOnly = await run({ scope: "src/auth.ts", query: "authenticate", zoom: 2 })
  expect(callsOnly).not.toContain("calls? authenticate")
  const inc = await run({ query: "login", include: ["src/*"] })
  expect(inc).toContain("src/login.ts")
  expect(inc).not.toContain("test/login.test.ts")
})

test("detects multiline JS/TS imports and normalizes relative backslash scopes", async () => {
  await writeFile(
    join(root, "src/multi.ts"),
    ["import {", "  login as doLogin,", '} from "./login"', "doLogin()"].join("\n"),
  )
  const result = await run({ scope: "src\\multi.ts", query: "login", zoom: 2 })
  expect(result).toContain("R src/multi.ts:1 imports src/login.ts")
})

test("supports budget presets, continuation cursors without duplicates, compact prefixes, stats, and tail sampling", async () => {
  for (let i = 0; i < 8; i++) await writeFile(join(root, `src/item${i}.ts`), `export function loginItem${i}() {}`)
  const first = await run({ query: "login", preset: "tiny", stats: true })
  expect(first).toContain("STOP ")
  expect(first).toContain("NEXT cursor=")
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(384)
  const cursorMatch = /cursor=(c_[a-z0-9]+)/.exec(first)
  expect(cursorMatch).toBeTruthy()
  const second = await run({ query: "login", preset: "deep", cursor: cursorMatch![1], stats: true })
  expect(second).toContain("STATS ")
  const firstRows = first.split("\n").filter((l) => l.startsWith("H "))
  const secondRows = second.split("\n").filter((l) => l.startsWith("H "))
  for (const row of firstRows) expect(secondRows).not.toContain(row)

  const compact = await run({ query: "login", scope: "src", compact: true })
  expect(compact).toContain("@ src/")

  await writeFile(join(root, "src/big.ts"), " ".repeat(40000) + "\nexport function loginTail() {}\n")
  const tail = await run({ scope: "src/big.ts", query: "login", sample: "tail" })
  expect(tail).toContain("function loginTail")
})

test("resolves relative imports, tsconfig path aliases, barrel re-exports, dependents, and exports", async () => {
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
    }),
  )
  await writeFile(join(root, "src/barrel.ts"), 'export { login } from "@/login"\n')
  await writeFile(
    join(root, "src/consumer.ts"),
    'import { login } from "./barrel"\nexport function useLogin() { return login() }\n',
  )
  const deps = await run({ scope: "src/barrel.ts", query: "login", intent: "dependencies" })
  expect(deps).toContain("R src/barrel.ts:1 re-exports src/login.ts")
  const consumers = await run({ query: "login", intent: "dependents" })
  expect(consumers).toContain("R src/barrel.ts:1 re-exports src/login.ts")
  expect(consumers).toContain("R src/index.ts:1 imports src/login.ts")
  const api = await run({ scope: "src/barrel.ts", query: "login", intent: "exports" })
  expect(api).toContain("R src/barrel.ts:1 re-exports src/login.ts")
  const related = await run({ scope: "src/login.ts", query: "login", intent: "related" })
  expect(related).toContain("src/login.ts")
})

test("supports impact, error origin, stack trace parsing, and graceful git fallback", async () => {
  await writeFile(join(root, "src/errors.ts"), 'export function failLogin() {\n  throw new Error("bad login")\n}\n')
  const impact = await run({ query: "login", intent: "impact" })
  expect(impact).toContain("H test/login.test.ts:1 tests? login")
  expect(impact).toContain("R src/index.ts:1 imports src/login.ts")
  const err = await run({ query: "at login (src/errors.ts:2:3)", intent: "error" })
  expect(err).toContain("H src/errors.ts:2 stack frame")
  expect(err).toContain("H src/errors.ts:2 error origin")
  const changes = await run({ query: "login", intent: "changes" })
  expect(changes).toContain("STOP ")
})

test("detects routes, architecture hooks, config files, and expanded language imports", async () => {
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
  await writeFile(join(root, "src/server.ts"), 'app.post("/api/login", () => {})\n')
  await writeFile(join(root, "src/plugin.ts"), "export default Plugin.define({})\n")
  await writeFile(join(root, "src/Main.java"), "import com.example.Auth;\npublic class Main {}\n")
  const routes = await run({ query: "login", intent: "routes" })
  expect(routes).toContain("H src/server.ts:1 route POST /api/login")
  const arch = await run({ query: "", intent: "architecture" })
  expect(arch).toContain("D pnpm-workspace.yaml:1 workspace")
  expect(arch).toContain("H src/plugin.ts:1 opencode Plugin.define")
  const cfg = await run({ query: "", intent: "config" })
  expect(cfg).toContain("D pnpm-workspace.yaml:1 config")
  const java = await run({ scope: "src/Main.java", query: "Auth", zoom: 2 })
  expect(java).toContain("imports? com.example.Auth")
})

test("loads .carto.json, respects .cartoignore, and caches with mtime invalidation", async () => {
  await writeFile(join(root, ".cartoignore"), "skipme.ts\n")
  await writeFile(join(root, "src/skipme.ts"), "export function loginSkipMe() {}")
  await writeFile(join(root, "src/cached.ts"), "export function loginV1() {}")
  await writeFile(
    join(root, ".carto.json"),
    JSON.stringify({
      preset: "quick",
      exclude: ["**/excluded.ts"],
      cache: { enabled: true, maxEntries: 32 },
    }),
  )
  await writeFile(join(root, "src/excluded.ts"), "export function loginExcluded() {}")
  const first = await run({ query: "login" })
  expect(first).not.toContain("skipme.ts")
  expect(first).not.toContain("excluded.ts")
  expect(first).toContain("loginV1")
  await writeFile(join(root, "src/cached.ts"), "export function loginV2Longer() {}")
  const second = await run({ query: "login" })
  expect(second).toContain("loginV2Longer")
  expect(second).not.toContain("loginV1")
})
