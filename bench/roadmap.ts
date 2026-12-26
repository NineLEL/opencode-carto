import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { cpus, release, tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

export const files = {
  "api.ts": `import { persist as save } from './store'
export function checkout() { return save() }
export function preview() { return save }`,
  "store.ts": `export function persist() { return ledgerInsert() }
function ledgerInsert() { return true }`,
  "app.ts": `import { checkout } from './api'
export function submit() { return checkout() }`,
  "fake.ts": `// ledger insert
export function unrelated() {}
export function persist() {}
persist()`,
  "app.test.ts": `import { submit } from './app'
submit()`,
}

export const budget = { bytes: 2048, steps: 64, peek: 0, format: "json", preset: "full" } as const
type Hit = { file: string; line: number; conf: string; symbol?: string; target?: string }
type Task = { id: string; query: Query; expected: string[]; forbidden: string[] }
export const tasks: Task[] = [
  {
    id: "caller",
    query: { intent: "callers", query: "persist", targetFile: "store.ts", match: "exact" },
    expected: ["api.ts:2"],
    forbidden: ["api.ts:3", "fake.ts:4"],
  },
  {
    id: "caller-negative",
    query: { intent: "callers", query: "preview", targetFile: "api.ts", match: "exact" },
    expected: [],
    forbidden: ["api.ts:3"],
  },
  {
    id: "search",
    query: { intent: "concept", query: "ledger insert" },
    expected: ["store.ts:2", "store.ts:1"],
    forbidden: ["fake.ts:2"],
  },
  { id: "search-negative", query: { intent: "concept", query: "telemetry" }, expected: [], forbidden: ["fake.ts:2"] },
  {
    id: "entry",
    query: { intent: "definitions", query: "submit" },
    expected: ["app.ts:2"],
    forbidden: ["app.test.ts:2"],
  },
  {
    id: "path",
    query: { intent: "path", query: "submit", to: "persist", toFile: "store.ts" },
    expected: ["app.ts:2", "api.ts:2"],
    forbidden: ["fake.ts:4"],
  },
  {
    id: "tests",
    query: { intent: "callers", query: "submit", targetFile: "app.ts" },
    expected: ["app.test.ts:2"],
    forbidden: ["api.ts:2"],
  },
  {
    id: "disconnected",
    query: { intent: "path", query: "submit", to: "persist", toFile: "fake.ts" },
    expected: [],
    forbidden: ["app.ts:2", "api.ts:2"],
  },
]

export function score(task: Task, hits: Hit[]) {
  const actual = [...new Set(hits.map((h) => `${h.file}:${h.line}`))]
  const missing = task.expected.filter((site) => !actual.includes(site))
  const extra = actual.filter((site) => !task.expected.includes(site))
  const forbidden = actual.filter((site) => task.forbidden.includes(site))
  return { actual, missing, extra, forbidden, correct: task.expected.length - missing.length }
}

export async function sample(root: string, task: Task) {
  const hits: Hit[] = []
  let bytes = 0,
    calls = 0,
    cursor: string | undefined
  const started = performance.now()
  do {
    if (++calls > 16) throw Error(`incomplete: ${task.id}`)
    const raw = await map(root, { ...task.query, ...budget, cursor }, async () => {}, AbortSignal.timeout(10000), {
      session: "roadmap",
      readOnly: true,
    })
    const page = JSON.parse(raw)
    if (Buffer.byteLength(raw) > budget.bytes || (!page.cursor && !["complete", "no_matches"].includes(page.stop)))
      throw Error(raw)
    bytes += Buffer.byteLength(raw)
    hits.push(...page.hits)
    cursor = page.cursor
  } while (cursor)
  return { ms: performance.now() - started, bytes, calls, hits }
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "carto-eval-"))
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(root, name), text)))
  return root
}

async function run() {
  const root = await fixture()
  try {
    const warm: number[] = []
    const results = []
    let cold = 0
    for (let i = 0; i <= 25; i++) {
      for (const task of tasks) {
        const { ms, hits, bytes, calls } = await sample(root, task)
        if (i) {
          warm.push(ms)
          continue
        }
        if (!results.length) cold = ms
        const resolved = hits.filter((h) => h.conf === "R")
        results.push({
          id: task.id,
          ...score(task, hits),
          resolved: resolved.length,
          resolvedCorrect: score(task, resolved).correct,
          expected: task.expected.length,
          bytes,
          calls,
        })
      }
    }
    return { cold, warm, results }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export function p95(values: number[]) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]
}

if (import.meta.main) {
  if (process.argv.includes("--worker")) console.log(JSON.stringify(await run()))
  else {
    const runs = Array.from({ length: 5 }, (): Awaited<ReturnType<typeof run>> =>
      JSON.parse(execFileSync(process.execPath, [import.meta.path, "--worker"], { encoding: "utf8" })),
    )
    const results = runs[0].results
    const callers = results.filter((r) => r.id.startsWith("caller"))
    const investigation = results.filter((r) => ["entry", "path", "tests"].includes(r.id))
    const sum = (
      rows: typeof results,
      key: "bytes" | "calls" | "correct" | "expected" | "resolved" | "resolvedCorrect",
    ) => rows.reduce((s, r) => s + r[key], 0)
    const ratio = (a: number, b: number) => (b ? a / b : null)
    console.log(
      JSON.stringify(
        {
          revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
          environment: {
            platform: process.platform,
            arch: process.arch,
            os: release(),
            cpu: cpus()[0].model,
            bun: Bun.version,
            rust: execFileSync("rustc", ["-V"], { encoding: "utf8" }).trim(),
          },
          budget,
          coldMs: runs.map((r) => r.cold),
          coldP95Ms: p95(runs.map((r) => r.cold)),
          warmSamples: runs.flatMap((r) => r.warm).length,
          warmP95Ms: p95(runs.flatMap((r) => r.warm)),
          precision: ratio(
            sum(results, "correct"),
            results.reduce((s, r) => s + r.actual.length, 0),
          ),
          recall: ratio(sum(results, "correct"), sum(results, "expected")),
          resolvedPrecision: ratio(sum(callers, "resolvedCorrect"), sum(callers, "resolved")),
          callerRecall: ratio(sum(callers, "correct"), sum(callers, "expected")),
          investigation: { bytes: sum(investigation, "bytes"), calls: sum(investigation, "calls") },
          stable: runs.every((r) => JSON.stringify(r.results) === JSON.stringify(results)),
          results,
        },
        null,
        2,
      ),
    )
  }
}
