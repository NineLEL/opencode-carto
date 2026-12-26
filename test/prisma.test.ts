import { expect, test } from "bun:test"
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { map, type Query } from "../src/map"

async function links(files: Record<string, string>, options: Partial<Query> = {}) {
  const root = await mkdtemp(join(tmpdir(), "carto-prisma-"))
  try {
    for (const [name, source] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true })
      await writeFile(join(root, name), source)
    }
    let cursor: string | undefined
    const hits = []
    for (let i = 0; i < 32; i++) {
      const query = options.query ?? "User"
      const result = await map(
        root,
        cursor
          ? { query, cursor }
          : { query, intent: "references", match: "exact", steps: 2, bytes: 1024, format: "json", ...options },
        async () => {},
        AbortSignal.timeout(10000),
        { readOnly: true },
      )
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(1024)
      const page = JSON.parse(result)
      hits.push(...page.hits)
      cursor = page.cursor
      if (!cursor) return hits.filter((h) => h.kind === "prisma")
    }
    throw Error("pagination stalled")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const model = "// model Fake { }\nmodel User {\n id Int @id\n}"
const client = "import {PrismaClient as Client} from '@prisma/client'; export const db=new Client()"

test("Prisma references: follow constructor, import and immutable aliases to a schema model", async () => {
  const files = {
    "db.ts": client,
    "prisma/schema.prisma": model,
    "use.ts": `import {db as store} from './db'; const alias=store\nalias.user.findMany()\nstore.user.update({})`,
  }
  const hits = await links(files)
  expect(hits).toHaveLength(2)
  expect(hits.find((h) => h.line === 2)).toMatchObject({
    file: "use.ts",
    target: "prisma/schema.prisma",
    symbol: "User",
    conf: "R",
    detail: "prisma user.findMany -> prisma/schema.prisma:2 model User",
  })
  expect(await links(files, { exclude: ["**/*.prisma"] })).toEqual([])
  expect(await links(files, { intent: "related", targetFile: "prisma/schema.prisma" })).toHaveLength(2)
})

test("Prisma: ignore same-name objects, shadowed clients, unrelated constructors and comments", async () => {
  const files = {
    "schema.prisma": model,
    "db.ts": `${client}\nconst prisma={user:{}}; prisma.user.findMany(); function f(db:any){db.user.findMany()} db.user.custom(); db.fake.create({}); // db.user.findFirst()`,
    "other.ts": `import {PrismaClient} from 'other'; const db=new PrismaClient(); db.user.findFirst()`,
  }
  expect(await links(files, { query: "*" })).toEqual([])
})

test("Prisma: suppress ambiguous default clients and disambiguate custom generator outputs", async () => {
  expect(await links({ "a.prisma": model, "b.prisma": model, "db.ts": `${client}; db.user.findUnique({})` })).toEqual(
    [],
  )
  const custom = (name: string) =>
    `generator client {\n provider = "prisma-client"\n output = "../generated/${name}"\n}\n${model}`
  const hits = await links({
    "schemas/a.prisma": custom("a"),
    "schemas/b.prisma": custom("b"),
    "db.ts": `import {PrismaClient} from './generated/b/client'; const db=new PrismaClient(); db.user.count()`,
  })
  expect(hits).toHaveLength(1)
  expect(hits[0].target).toBe("schemas/b.prisma")
})
