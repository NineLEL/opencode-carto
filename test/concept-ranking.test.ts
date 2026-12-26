import { test, expect } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

test("concepts rank actual calls and used imports above comments, with bounded local propagation", async () => {
  const root = await mkdtemp(join(tmpdir(), "carto-ranking-"))
  try {
    await writeFile(
      join(root, "service.ts"),
      `import {run as send} from './receipt_queue'
// ledger insert
export function unrelated() {}
export function persist() { ledgerInsert() }
export function proxy() { persist() }
export function outer() { proxy() }
export function deliver() { send() }
export function idle() { return send }
export function ledgerInsert() {}`,
    )
    const search = async (query: string, options: Partial<Query> = {}) => {
      const raw = await map(
        root,
        { query, intent: "concept", preset: "full", format: "json", zoom: 1, ...options },
        async () => {},
        AbortSignal.timeout(5000),
        { readOnly: true },
      )
      return JSON.parse(raw).hits.map((hit: { symbol: string }) => hit.symbol)
    }
    expect(await search("ledger insert")).toEqual(["ledgerInsert", "persist", "proxy"])
    expect(await search("receipt queue")).toEqual(["deliver"])
    expect(await search("receipt queue", { strict: true })).toEqual([])
    expect(await search("ledgerInsert", { match: "exact" })).toEqual(["ledgerInsert"])
    for (const name of ["b", "a"]) await writeFile(join(root, `${name}.ts`), `export function ${name}Quota(){}`)
    expect(await search("the quota")).toEqual(["aQuota", "bQuota"])
    expect(await search("the quota")).toEqual(["aQuota", "bQuota"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
