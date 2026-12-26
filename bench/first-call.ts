import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map, type Query } from "../src/map"

type Hit = { file: string; symbol: string; kind: string; target?: string }
type Page = { hits: Hit[]; stop: string; hint?: string; suggestions?: { symbol: string; file: string; line: number }[] }
type Outcome = "hit" | "suggestion" | "hint" | "miss"

const api = "export function saveOrder() {\n  return 731\n}\n"
const ordinary = {
  "api.ts": api,
  "main.ts": "import { saveOrder } from './api'\nexport function checkout() { return saveOrder() }\n",
}
const late = {
  ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a${i}.ts`, `export const filler${i} = ${i}\n`])),
  "zz.ts": "export function reconcileLedger() {}\n",
}
const large = { "ledger.ts": "// filler\n".repeat(4096) + "export function archiveLedger() {}\n" }

function find(file: string, symbol: string, kind: string, target?: string) {
  return ({ hits }: Page): Outcome =>
    hits.some((h) => h.file === file && h.symbol === symbol && h.kind === kind && (!target || h.target === target))
      ? "hit"
      : "miss"
}

const results: { name: string; outcome: Outcome; stop: string; hint?: string }[] = []

// Fresh roots prevent an earlier query from warming the next case. Never follow a cursor.
async function measure(
  name: string,
  files: Record<string, string>,
  input: Query,
  score: (page: Page, raw: string) => Outcome,
) {
  const root = await mkdtemp(join(tmpdir(), "carto-first-call-"))
  try {
    for (const [file, source] of Object.entries(files)) await writeFile(join(root, file), source)
    const query = { format: "json" as const, ...input }
    const raw = await map(root, query, async () => {}, AbortSignal.timeout(60000), { readOnly: true })
    const page: Page =
      query.format === "json" ? JSON.parse(raw) : { hits: [], stop: /^STOP (\w+)/m.exec(raw)?.[1] ?? "invalid" }
    const outcome = score(page, raw)
    results.push({ name, outcome, stop: page.stop, hint: page.hint })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await measure("exact", ordinary, { query: "saveOrder", match: "exact" }, find("api.ts", "saveOrder", "decl"))
await measure(
  "definition",
  ordinary,
  { query: "Where is saveOrder defined?" },
  find("api.ts", "saveOrder", "definition"),
)
await measure(
  "caller",
  ordinary,
  { query: "Who calls saveOrder?" },
  find("main.ts", "checkout", "calls", "api.ts:saveOrder"),
)
await measure("late-file", late, { query: "reconcileLedger" }, find("zz.ts", "reconcileLedger", "decl"))
await measure("large-file", large, { query: "archiveLedger" }, find("ledger.ts", "archiveLedger", "decl"))
function scoreTypo({ hits, stop, suggestions }: Page): Outcome {
  const suggestion = suggestions?.[0]
  return stop === "no_matches" &&
    !hits.length &&
    suggestions?.length === 1 &&
    suggestion?.symbol === "saveOrder" &&
    suggestion.file === "api.ts" &&
    suggestion.line === 1
    ? "suggestion"
    : "miss"
}
await measure("typo", ordinary, { query: "saveOrdr" }, scoreTypo)
await measure("context", ordinary, { query: "saveOrder", format: "default" }, (_, raw) =>
  /^[DRH] api\.ts:1 function saveOrder\b/m.test(raw) && /^\s*2\|\s*return 731\s*$/m.test(raw) ? "hit" : "miss",
)
await measure("scoped-miss", ordinary, { query: "checkout", scope: "api.ts" }, (page) =>
  page.stop === "no_matches" &&
  !page.hits.length &&
  /(?:omit|remove|drop|broaden|widen)\s+(?:the )?scope/i.test(page.hint ?? "")
    ? "hint"
    : "miss",
)

const count = (outcome: Outcome) => results.filter((r) => r.outcome === outcome).length
const misses = results.filter((r) => r.outcome === "miss").map((r) => r.name)
console.log(
  JSON.stringify(
    {
      total: results.length,
      successes: results.length - misses.length,
      hits: count("hit"),
      suggestions: count("suggestion"),
      hints: count("hint"),
      misses,
      results,
    },
    null,
    2,
  ),
)
