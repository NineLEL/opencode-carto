import { test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtemp, rm, writeFile, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { map, type Query } from "../src/map"

let root: string
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=Carto", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: root, stdio: "ignore" },
  )
const put = (file: string, text: string) => writeFile(join(root, file), text)
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "carto-review-"))
  git("init", "-q")
  await put("api.ts", "export function send(n:number){return n}\nexport function skip(){}\n")
  await put("app.ts", "import {send,skip} from './api'\nexport function relay(){send(1)}\nskip()")
  await put("app.test.ts", "import {relay} from './app'\nrelay()")
  await put("old.ts", "export function old(){}")
  git("add", ".")
  git("commit", "-qm", "base")
  git("branch", "base")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
async function run(q: Partial<Query> = {}) {
  const raw = await map(
    root,
    { query: "*", intent: "changed-impact", baseRef: "base", format: "json", bytes: 2048, ...q },
    async () => {},
    AbortSignal.timeout(10000),
  )
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(q.bytes ?? 2048)
  return JSON.parse(raw)
}
test("committed hunks select callers and linked tests and compare signatures", async () => {
  await put("api.ts", "export function send(n:string){return n}\nexport function skip(){}\n")
  git("commit", "-qam", "change")
  const { hits } = await run()
  expect(hits.map((h: any) => h.kind)).toEqual(expect.arrayContaining(["hunk", "signature", "calls", "tests"]))
  expect(hits.some((h: any) => h.kind === "missing-test-link" || h.target === "api.ts:skip")).toBe(false)
  expect((await run({ baseRef: "HEAD" })).hits).toEqual([])
  expect((await run({ baseRef: "HEAD~1" })).hits).toEqual(hits)
})
test("body-only edits report missing links separately from execution coverage", async () => {
  await put("api.ts", "export function send(n:number){return n}\nexport function skip(){return 1}\n")
  const { hits } = await run({ changedOnly: true, baseRef: undefined })
  expect(hits.find((h: any) => h.kind === "missing-test-link")).toMatchObject({
    symbol: "skip",
    conf: "H",
    detail: expect.stringContaining("execution coverage unknown"),
  })
  expect(hits.some((h: any) => h.kind === "signature" || h.kind === "tests")).toBe(false)
})
test("rename, deletion and untracked rows respect path filters", async () => {
  git("mv", "api.ts", "new name.ts")
  await unlink(join(root, "old.ts"))
  await put("fresh.ts", "export function fresh(){}")
  for (const intent of ["changes", "changed-impact"] as const) {
    const { hits } = await run({ intent })
    expect(hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "new name.ts", kind: "renamed", detail: "renamed from api.ts" }),
        expect.objectContaining({ file: "old.ts", kind: "deleted" }),
        expect.objectContaining({ file: "fresh.ts", kind: "untracked" }),
      ]),
    )
    expect(JSON.stringify(await run({ intent, exclude: ["old.ts", "api.ts"] }))).not.toMatch(/old\.ts|api\.ts/)
  }
})
test("reject invalid refs, changed cursor arguments and moved bases", async () => {
  for (const baseRef of ["--help", "missing", "HEAD:api.ts", "HEAD..base", "@{1}", "a\n"])
    expect((await run({ baseRef })).stop).toBe("invalid_base")
  await put("api.ts", "export function send(){}")
  const { cursor } = await run({ steps: 1 })
  expect(cursor).toBeTruthy()
  expect((await run({ cursor, baseRef: "HEAD" })).stop).toBe("invalid_cursor")
  git("commit", "-qam", "change")
  git("branch", "-f", "base", "HEAD")
  expect((await run({ cursor })).stop).toBe("stale_cursor")
})
