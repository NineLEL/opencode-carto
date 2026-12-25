import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeCursorId, peekCursor, saveCursor, takeCursor } from "../src/budget"
import { map, type Query } from "../src/map"
import { ambiguity } from "../src/questions"
import { parseFile } from "../src/graph"

const allow = async () => {}
const signal = () => AbortSignal.timeout(10000)

async function withRepo(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "carto-wave12-"))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("git hardening blocks fsmonitor execution, authorizes .git, and guards symlinks/ignored ancestors", () =>
  withRepo(async (root) => {
    const marker = join(root, "pwned.txt")
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" })
    git("init", "-q")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    await writeFile(join(root, "app.ts"), "export function alpha() { return 1 }\n")
    git("add", "app.ts")
    git("commit", "-q", "-m", "init")
    git("config", "core.fsmonitor", `sh -c 'touch "${marker}"'`)
    await writeFile(join(root, "app.ts"), "export function alpha() { return 2 }\n")
    await writeFile(join(root, "secret.ts"), "export const secret = 1\n")
    try {
      await symlink(join(root, "secret.ts"), join(root, "link.ts"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error
    }

    const checkedPaths: string[] = []
    const out = await map(
      root,
      { query: "*", intent: "changes", format: "json" },
      async (_action, path) => {
        checkedPaths.push(path)
      },
      signal(),
    )
    expect(existsSync(marker)).toBe(false)
    expect(checkedPaths.some((p) => p.endsWith("/.git") || p.endsWith("\\.git"))).toBe(true)
    const files = JSON.parse(out).hits.map((h: { file: string }) => h.file)
    expect(files).toContain("app.ts")
    expect(files).not.toContain("link.ts")

    await expect(
      map(
        root,
        { query: "alpha", intent: "history", scope: "app.ts" },
        async (_action, path) => {
          if (path.endsWith("/.git") || path.endsWith("\\.git")) throw new Error("git denied")
        },
        signal(),
      ),
    ).rejects.toThrow("git denied")
    expect(existsSync(marker)).toBe(false)

    await mkdir(join(root, "ignored_dir"), { recursive: true })
    await writeFile(join(root, ".gitignore"), "ignored_dir/\n")
    await writeFile(join(root, "ignored_dir", "boom.ts"), "export function boom() { throw new Error('x') }\n")
    const errOut = await map(
      root,
      { query: "Error: fail\n    at boom (ignored_dir/boom.ts:1:1)", intent: "error", format: "json" },
      allow,
      signal(),
    )
    expect(JSON.parse(errOut).hits.some((h: { file: string }) => h.file === "ignored_dir/boom.ts")).toBe(false)
  }))

test("text pagination at bytes:128 preserves NEXT cursor without dropping or duplicating hits", () =>
  withRepo(async (root) => {
    for (let i = 0; i < 6; i++) {
      await writeFile(join(root, `mod${i}.ts`), `export function targetHit${i}() { return ${i} }\n`)
    }
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let pageIdx = 0; pageIdx < 12; pageIdx++) {
      const out = await map(root, { query: "targetHit", bytes: 128, cursor }, allow, signal())
      expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(128)
      const lines = out.split("\n")
      for (const line of lines) {
        if (line.startsWith("H ") || line.startsWith("D ") || line.startsWith("R ")) {
          expect(seen.has(line)).toBe(false)
          seen.add(line)
        }
      }
      const next = lines.find((l) => l.startsWith("NEXT cursor="))
      if (!next) break
      cursor = next.match(/cursor=([^\s]+)/)?.[1]
    }
    expect(seen.size).toBe(6)

    const early = await map(root, { query: "What calls this function?", bytes: 128 }, allow, signal())
    expect(Buffer.byteLength(early, "utf8")).toBeLessThanOrEqual(128)
    expect(early).toContain("STOP no_matches")
  }))

test("ambiguity falls back when graph files are absent from Rust cache", () => {
  const a = parseFile("uncached-a", "a.ts", ["export function dup() {}"], "export function dup() {}", false, 256).graph
  const b = parseFile("uncached-b", "b.ts", ["export function dup() {}"], "export function dup() {}", false, 256).graph
  const msg = ambiguity([a, b], { query: "dup", intent: "callers", match: "exact" })
  expect(msg).toContain("Multiple definitions")
})

test("unconfigured graph traversal handles >64 files in one page and per-session cursors isolate sessions", () =>
  withRepo(async (root) => {
    await writeFile(join(root, "core.ts"), "export function pivot() { return 42 }\n")
    for (let i = 0; i < 80; i++) {
      await writeFile(join(root, `f${String(i).padStart(3, "0")}.ts`), `export const n${i} = ${i}\n`)
    }
    await writeFile(join(root, "zzz_caller.ts"), "import { pivot } from './core'\nexport function run() { pivot() }\n")
    const raw = await map(root, { query: "Who calls pivot?", format: "json" }, allow, signal())
    const parsed = JSON.parse(raw)
    expect(parsed.stop).toBe("complete")
    expect(parsed.hits.some((h: { file: string }) => h.file === "zzz_caller.ts")).toBe(true)

    const bId = makeCursorId()
    saveCursor({
      id: bId,
      queue: [],
      deferred: [],
      partial: false,
      emitted: new Set(),
      visited: new Set(),
      usedTotal: 0,
      dirs: 0,
      files: 0,
      ignoreRules: [],
      meta: { base: root, query: "q", depth: 1, wide: false, session: "session-B" },
    })
    for (let i = 0; i < 80; i++) {
      saveCursor({
        id: makeCursorId(),
        queue: [],
        deferred: [],
        partial: false,
        emitted: new Set(),
        visited: new Set(),
        usedTotal: 0,
        dirs: 0,
        files: 0,
        ignoreRules: [],
        meta: { base: root, query: "q", depth: 1, wide: false, session: "session-A" },
      })
    }
    expect(peekCursor(bId)).toBeDefined()
    takeCursor(bId)
  }))

test("AST/semantic coverage handles JSX, value refs, arrow fields, require, inheritance, Vue, and Rust", () =>
  withRepo(async (root) => {
    await writeFile(join(root, "ui.ts"), "export function Button() {}\nexport function onSave() {}\n")
    await writeFile(
      join(root, "App.tsx"),
      "import { Button, onSave } from './ui'\nexport class Box { run = () => { onSave() } }\nexport function App() { const m = { fn: onSave }; return <Button onClick={onSave} {...m} /> }\n",
    )
    await writeFile(join(root, "cjs_api.js"), "export function saveCjs() {}\n")
    await writeFile(
      join(root, "cjs_use.js"),
      "const {\n  saveCjs,\n} = require('./cjs_api')\nexport function go() { saveCjs() }\n",
    )
    await writeFile(join(root, "base.ts"), "export class Base { work() {} }\n")
    await writeFile(join(root, "barrel.ts"), "export { Base } from './base'\n")
    await writeFile(
      join(root, "child.ts"),
      "import { Base } from './barrel'\nexport class Child extends Base { run() { super.work() } }\n",
    )
    await writeFile(
      join(root, "Comp.vue"),
      '<template><div /></template>\n<script setup lang="ts" generic="T extends Record<string, any>">\nimport { onSave } from "./ui"\nexport function submit(x: T) { onSave(); return x }\n</script>\n',
    )
    await writeFile(
      join(root, "lib.rs"),
      "/*\nuse crate::fake::Ghost;\n*/\nuse crate::real::Item;\npub fn borrow<'a>(x: &'a str) -> &'a str {\n  helper(x)\n}\n",
    )
    await writeFile(join(root, "app.py"), '"""\nimport fake_doc\n"""\nimport real_pkg\n')

    const jsxCallers = JSON.parse(
      await map(root, { query: "Button", intent: "callers", format: "json" }, allow, signal()),
    )
    expect(jsxCallers.hits.some((h: { file: string }) => h.file === "App.tsx")).toBe(true)

    const onSaveRefs = JSON.parse(
      await map(root, { query: "onSave", intent: "references", format: "json" }, allow, signal()),
    )
    expect(onSaveRefs.hits.some((h: { file: string }) => h.file === "App.tsx")).toBe(true)
    expect(onSaveRefs.hits.some((h: { file: string }) => h.file === "Comp.vue")).toBe(true)

    const cjsCallers = JSON.parse(
      await map(root, { query: "saveCjs", intent: "callers", format: "json" }, allow, signal()),
    )
    expect(cjsCallers.hits.some((h: { file: string }) => h.file === "cjs_use.js")).toBe(true)

    const superCallers = JSON.parse(
      await map(root, { query: "Base.work", intent: "callers", format: "json" }, allow, signal()),
    )
    expect(superCallers.hits.some((h: { file: string }) => h.file === "child.ts")).toBe(true)

    const vueSemantic = JSON.parse(
      await map(root, { query: "onSave", intent: "usages", stats: true, bytes: 2048, format: "json" }, allow, signal()),
    )
    expect(vueSemantic.coverage.resolution).toBe("oxc")
    expect(vueSemantic.hits.some((h: { file: string }) => h.file === "Comp.vue")).toBe(true)

    const rsDecls = await map(root, { query: "borrow", scope: "lib.rs" }, allow, signal())
    expect(rsDecls).toContain("fn borrow")
    const pyDeps = await map(root, { query: "*", intent: "dependencies", scope: "app.py" }, allow, signal())
    expect(pyDeps).not.toContain("fake_doc")
  }))

test("semantic definitions filter parameters/exports and export * ambiguity stays unresolved", () =>
  withRepo(async (root) => {
    await writeFile(join(root, "a.ts"), "export function dup() { return 1 }\n")
    await writeFile(join(root, "b.ts"), "export function dup() { return 2 }\n")
    await writeFile(join(root, "barrel.ts"), "export * from './a'\nexport * from './b'\nexport * as ns from './a'\n")
    await writeFile(
      join(root, "use.ts"),
      "import { dup, ns } from './barrel'\nfunction helper(dup: number) { return dup }\nexport function run() { dup(); return ns.dup() }\n",
    )
    const defs = JSON.parse(
      await map(root, { query: "dup", intent: "definitions", exported: true, format: "json" }, allow, signal()),
    )
    expect(defs.hits.map((h: { file: string }) => h.file).sort()).toEqual(["a.ts", "b.ts"])

    const uses = JSON.parse(
      await map(root, { query: "dup", intent: "usages", targetFile: "a.ts", format: "json" }, allow, signal()),
    )
    const useCalls = uses.hits.filter((h: { file: string; kind: string }) => h.file === "use.ts" && h.kind === "calls")
    expect(useCalls).toHaveLength(1)
  }))

test("modern layouts allow src/build, $routes, config dotfiles, and hydrate factStore hits", () =>
  withRepo(async (root) => {
    await mkdir(join(root, "src/build"), { recursive: true })
    await mkdir(join(root, "src/routes"), { recursive: true })
    await mkdir(join(root, "build"), { recursive: true })
    await mkdir(join(root, ".github/workflows"), { recursive: true })
    await writeFile(join(root, "src/build/runner.ts"), "export function runBuild() { return 1 }\n")
    await writeFile(join(root, "src/routes/$postId.tsx"), "export function PostPage() { return null }\n")
    await writeFile(join(root, "build/bundle.ts"), "export function bundledOnly() { return 2 }\n")
    await writeFile(join(root, ".eslintrc.json"), "{}\n")
    await writeFile(join(root, ".github/workflows/ci.yml"), "name: CI\n")

    const srcBuild = await map(root, { query: "runBuild" }, allow, signal())
    expect(srcBuild).toContain("src/build/runner.ts")

    const dollarRoute = await map(root, { query: "PostPage" }, allow, signal())
    expect(dollarRoute).toContain("src/routes/$postId.tsx")

    const rootBuildHidden = await map(root, { query: "bundledOnly" }, allow, signal())
    expect(rootBuildHidden).toContain("STOP no_matches")
    const rootBuildExplicit = await map(root, { query: "bundledOnly", scope: "build" }, allow, signal())
    expect(rootBuildExplicit).toContain("build/bundle.ts")

    const cfg = JSON.parse(await map(root, { query: "*", intent: "config", format: "json" }, allow, signal()))
    const cfgFiles = cfg.hits.map((h: { file: string }) => h.file)
    expect(cfgFiles).toContain(".eslintrc.json")
    expect(cfgFiles).toContain(".github/workflows/ci.yml")

    // factStore hydration test
    const kv = new Map<string, string>()
    const indexStorage = {
      get: async (k: string) => kv.get(k),
      set: async (k: string, v: string) => {
        kv.set(k, v)
      },
      delete: async (k: string) => {
        kv.delete(k)
      },
    }
    await writeFile(
      join(root, "src/caller.ts"),
      "import { runBuild } from './build/runner'\nexport function go() { runBuild() }\n",
    )
    const query: Query = { query: "runBuild", intent: "callers", scope: "src", format: "json" }
    const cold = JSON.parse(await map(root, query, allow, signal(), { indexStorage, session: "cold" }))
    expect(cold.hits.some((h: { file: string }) => h.file === "src/caller.ts")).toBe(true)
    const warm = JSON.parse(await map(root, query, allow, signal(), { indexStorage, session: "warm" }))
    expect(warm.hits.some((h: { file: string }) => h.file === "src/caller.ts")).toBe(true)
  }))
