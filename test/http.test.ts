import { expect, test } from "bun:test"
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { map, type Query } from "../src/map"

async function links(files: Record<string, string>, options: Partial<Query> = {}) {
  const root = await mkdtemp(join(tmpdir(), "carto-http-"))
  try {
    for (const [name, source] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true })
      await writeFile(join(root, name), source)
    }
    let cursor: string | undefined
    const hits = []
    for (let i = 0; i < 32; i++) {
      const query = options.query ?? "*"
      const result = await map(
        root,
        cursor ? { query, cursor } : { query, intent: "routes", steps: 2, bytes: 1024, format: "json", ...options },
        async () => {},
        AbortSignal.timeout(10000),
        { readOnly: true },
      )
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(1024)
      const page = JSON.parse(result)
      hits.push(...page.hits)
      cursor = page.cursor
      if (!cursor) return hits.filter((h) => h.kind === "http")
    }
    throw Error("pagination stalled")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("HTTP: fetch and axios match methods, params and literal prefixes across pages", async () => {
  const hits = await links({
    "server.ts": `import express from 'express'; const app=express(); const router=express.Router(); app.use('/api',router)
router.get('/users/:id',read)
router.post('/users/:id',write)`,
    "client.ts": `import http from 'axios'; const api=http.create({baseURL:'/api'})
fetch('/api/users/1?private=yes')
api.post('users/2',body)
fetch('/users/2')
fetch('/api/users/3',{method:'delete'})`,
  })
  expect(hits).toHaveLength(2)
  expect(hits).toContainEqual(
    expect.objectContaining({ line: 2, symbol: "GET /api/users/:id", conf: "R", target: "server.ts" }),
  )
  expect(hits).toContainEqual(expect.objectContaining({ line: 3, symbol: "POST /api/users/:id", conf: "R" }))
  expect(JSON.stringify(hits)).not.toContain("private")
})

test("HTTP: Fastify, Hono, Next exports and ambiguous targets", async () => {
  const hits = await links({
    "fast.ts": `import Fastify from 'fastify'; const app=Fastify(); app.route({method:'GET',url:'/a/:id',handler:read})`,
    "hono.ts": `import {Hono} from 'hono'; const a=new Hono().basePath('/a'); a.get('/1',read)`,
    "app/api/[id]/route.ts": `function GET() {}\nexport async function POST(){}`,
    "client.ts": `fetch('/a/1'); fetch('/api/2'); fetch('/api/2',{method:'post'})`,
  })
  expect(hits).toHaveLength(3)
  expect(hits.filter((h) => h.conf === "H")).toHaveLength(2)
  expect(hits.find((h) => h.conf === "R")?.detail).toContain("POST /api/:id -> app/api/[id]/route.ts:2")
})

test("HTTP: require explicit loopback host and port; reject foreign, dynamic and shadowed calls", async () => {
  const hits = await links({
    "server.ts": `import express from 'express'; const app=express(); app.listen(3000,'localhost'); app.get('/ok',handler)`,
    "client.ts": [
      "fetch('http://localhost:3000/ok')",
      "fetch('http://localhost:4000/ok')",
      "fetch('https://other.example/ok')",
      "fetch('//other.example/ok')",
      "fetch(`/o${id}`)",
      "fetch(url)",
      "fetch('/ok',{method})",
      "function f(fetch:any){ fetch('/ok') }",
      "const axios={get(){}}; axios.get('/ok')",
    ].join("\n"),
  })
  expect(hits).toHaveLength(1)
  expect(hits[0].line).toBe(1)
})

test("HTTP: related follows resolved router imports and filters by destination", async () => {
  const files = {
    "app.ts": `import {router as users} from './users'; app.use('/api',users)`,
    "users.ts": `import {Router} from 'express'; export const router=Router(); router.get('/u',read)`,
    "client.ts": `fetch('/api/u')`,
  }
  expect(await links(files, { intent: "related", targetFile: "users.ts" })).toHaveLength(1)
  expect(await links(files, { intent: "related", exclude: ["users.ts"] })).toEqual([])
})
