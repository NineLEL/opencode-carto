import { test, expect, beforeEach, afterEach } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { map, type MapOptions, type Query } from "../src/map"
import { budget, fixture } from "../bench/roadmap"
import { interpret } from "../src/questions"

let root: string
test("context joins reached HTTP and Prisma sites across traversal pages", async () => {
  await writeFile(
    join(root, "server.ts"),
    "import express from 'express'; const app=express()\napp.get('/users/:id',read)",
  )
  await writeFile(join(root, "schema.prisma"), "model User {\n id Int @id\n}")
  await writeFile(
    join(root, "lookup.ts"),
    `import {PrismaClient} from '@prisma/client'
const db=new PrismaClient()
export function lookup(){
  fetch('/users/1')
  return db.user.findMany()
}
function excluded(){fetch('/users/3')}`,
  )
  let cursor: string | undefined
  const rows = []
  for (let i = 0; i < 24; i++) {
    const page = JSON.parse(await request({ query: "Investigate lookup", steps: 2, cursor }))
    rows.push(...page.hits)
    cursor = page.cursor
    if (!cursor) break
  }
  expect(cursor).toBeUndefined()
  expect(rows.filter((h) => h.kind === "http")).toMatchObject([
    {
      file: "lookup.ts",
      line: 4,
      target: "server.ts",
      hop: 1,
      conf: "R",
      detail: expect.stringContaining("server.ts:2"),
    },
  ])
  expect(rows.filter((h) => h.kind === "prisma")).toMatchObject([
    {
      file: "lookup.ts",
      line: 5,
      target: "schema.prisma",
      hop: 1,
      conf: "R",
      detail: expect.stringContaining("schema.prisma:1"),
    },
  ])
})

test("context keeps dispatch and event uncertainty even with LSP enabled", async () => {
  await writeFile(
    join(root, "notify.ts"),
    `interface Port { save():void }
function leaf(){}
class Impl implements Port {save(){leaf()}}
const bus = new Bus()
function handle(){leaf()}
function listen(){bus.on('saved',handle)}
function send(p:Port){p.save();bus.emit('saved')}`,
  )
  let requests = 0
  const run = async (query: string) =>
    JSON.parse(
      await request(
        { intent: "context", query, lsp: true },
        {
          hostContext: {
            lsp: {
              references() {
                requests++
                return []
              },
              verify() {
                requests++
                return true
              },
            },
          },
        },
      ),
    ).hits
  const hits = await run("send")
  for (const kind of ["possible", "declared", "emits"])
    expect(hits).toContainEqual(expect.objectContaining({ kind, conf: "H" }))
  expect(hits).toContainEqual(expect.objectContaining({ target: "notify.ts:leaf", conf: "H" }))
  expect((await run("listen")).map((h: { kind: string }) => h.kind)).toEqual(["entry"])
  expect(requests).toBe(0)
})
beforeEach(async () => {
  root = await fixture()
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const request = (q: Partial<Query> = {}, options: MapOptions = {}) =>
  map(root, { ...budget, query: "Show context for submit", ...q }, async () => {}, AbortSignal.timeout(10000), {
    readOnly: true,
    ...options,
  })

test("context preserves investigation evidence in one bounded response", async () => {
  const raw = await request({ to: "persist", toFile: "store.ts" })
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(642)
  const page = JSON.parse(raw)
  expect(page.stop).toBe("complete")
  expect(page.hits).toMatchObject([
    { file: "app.ts", line: 2, kind: "entry", symbol: "submit", conf: "D" },
    { file: "app.ts", line: 2, kind: "calls", target: "api.ts:checkout", hop: 1, conf: "R" },
    { file: "api.ts", line: 2, kind: "storage", target: "store.ts:persist", hop: 2, conf: "R" },
    { file: "app.test.ts", line: 2, kind: "tests", target: "app.ts:submit", conf: "R" },
  ])
  expect(await request({ intent: "context", query: "submit", to: "persist", toFile: "store.ts" })).toContain(
    "store.ts:persist",
  )
})

test("disconnected paths never borrow unrelated names; scope and strict routing hold", async () => {
  const page = JSON.parse(await request({ to: "persist", toFile: "fake.ts" }))
  expect(page.hint).toContain("No resolved path")
  expect(page.hits.map((h: { kind: string }) => h.kind)).toEqual(["entry", "tests"])
  expect(JSON.parse(await request({ scope: "fake.ts" })).hits).toEqual([])
  expect(JSON.parse(await request({ depth: 1 })).hits.some((h: { hop: number }) => h.hop > 1)).toBe(false)
  expect(interpret({ query: "Investigate submit" })).toMatchObject({ intent: "context", query: "submit" })
  expect(interpret({ query: "How does submit work end to end?" })).toMatchObject({ intent: "context", query: "submit" })
  expect(interpret({ query: "Investigate submit", intent: "concept" }).intent).toBe("concept")
  expect(JSON.parse(await request({ query: "Investigate persist" })).hint).toContain("targetFile")
})

test("context reuses checked graph cursors and respects permissions", async () => {
  const all = JSON.parse(await request()).hits
  const seen = []
  let cursor: string | undefined
  for (let i = 0; i < 24; i++) {
    const raw = await request({ cursor, steps: 2, bytes: 320 })
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(320)
    const page = JSON.parse(raw)
    seen.push(...page.hits)
    cursor = page.cursor
    if (!cursor) break
  }
  expect(cursor).toBeUndefined()
  expect(seen).toEqual(all)
  for (const format of ["pointer", "json", "default"] as const)
    expect(Buffer.byteLength(await request({ format, bytes: 128 }))).toBeLessThanOrEqual(128)
  await expect(
    map(
      root,
      { query: "Investigate submit" },
      async (action, file) => {
        if (action === "read" && file.endsWith("app.ts")) throw Error("refused")
      },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow("refused")
  const first = JSON.parse(await request({ bytes: 300, checkStale: true }))
  await writeFile(join(root, "store.ts"), "export function changed() {}")
  expect(JSON.parse(await request({ cursor: first.cursor })).stop).toBe("stale_cursor")
})

test("relationships use authorized windows and preserve uncertainty", async () => {
  await writeFile(join(root, "schema.prisma"), "model Receipt {}")
  const page = JSON.parse(
    await request(
      { exclude: ["fake.ts"] },
      {
        relationshipHits(windows) {
          expect(windows.has("fake.ts")).toBe(false)
          expect(windows.has("schema.prisma")).toBe(true)
          return ["schema.prisma", "fake.ts"].map((target) => ({
            file: "api.ts",
            line: 2,
            kind: "prisma",
            symbol: "checkout",
            conf: "H" as const,
            target,
            score: 1,
            text: `H api.ts:2 prisma? ${target}:1`,
          }))
        },
      },
    ),
  )
  expect(page.hits.filter((h: { kind: string }) => h.kind === "prisma")).toMatchObject([
    { target: "schema.prisma", conf: "H", hop: 2 },
  ])
})
