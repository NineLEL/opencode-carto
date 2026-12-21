import type { IgnoreRule } from "./glob"
import type { GraphFile } from "./graph"
import type { FileStamp, PathSnapshot } from "./cache"
import { randomBytes } from "node:crypto"

export type BudgetPreset = "tiny" | "quick" | "normal" | "deep" | "full" | "auto"
export type FixedPreset = Exclude<BudgetPreset, "auto">

export const PRESETS: Record<FixedPreset, { steps: number; bytes: number; rows: number }> = {
  tiny: { steps: 10, bytes: 384, rows: 6 },
  quick: { steps: 18, bytes: 576, rows: 10 },
  normal: { steps: 24, bytes: 768, rows: 12 },
  deep: { steps: 48, bytes: 1536, rows: 24 },
  full: { steps: 64, bytes: 2048, rows: 32 },
}

export function resolvePreset(preset?: BudgetPreset): { steps: number; bytes: number; rows: number } {
  if (!preset || preset === "auto") return PRESETS.normal
  return PRESETS[preset] ?? PRESETS.normal
}

export interface CursorMeta {
  originalQuestion?: string
  checkStale?: boolean
  shard?: boolean
  to?: string
  toFile?: string
  expression?: string
  explain?: boolean
  changedOnly?: boolean
  strict?: boolean
  session?: string
  targetFile?: string
  preset?: BudgetPreset
  steps?: number
  bytes?: number
  adaptive?: boolean
  config?: string
  base: string
  query: string
  depth: number
  wide: boolean
  sample?: "head" | "tail"
  offset?: number
  scope?: string
  intent?: string
  zoom?: 0 | 1 | 2
  ext?: string[]
  match?: string
  kind?: string[]
  exported?: boolean
  include?: string[]
  exclude?: string[]
  signatures?: boolean
  format?: "default" | "pointer" | "json"
  peek?: number
  compact?: boolean
  stats?: boolean
  cochange?: boolean
}

export interface CursorState {
  ambiguity?: string
  diagnostics?: Record<string, number>
  gitState?: string
  unresolved?: number
  windows?: Map<string, string>
  stamps?: Map<string, FileStamp>
  snapshots?: Map<string, PathSnapshot>
  briefs?: string[]
  total?: number
  lineOffsets?: Map<string, number>
  retry?: string[]
  partial?: boolean
  graph?: GraphFile[]
  id: string
  queue: { path: string; directory: boolean; score: number; offset?: number }[]
  deferred: {
    file: string
    text: string
    score: number
    conf?: "D" | "R" | "H"
    line?: number
    col?: number
    symbol?: string
    dir?: boolean
    kind?: string
    target?: string
    hop?: number
  }[]
  emitted: Set<string>
  visited: Set<string>
  usedTotal: number
  dirs: number
  files: number
  ignoreRules?: IgnoreRule[]
  meta?: CursorMeta
}

const MAX_CURSORS = 64
const MAX_FACTS = 500_000
export class CapacityError extends Error {}
const cursors = new Map<string, CursorState>()
// Saved snapshots are consumed before mutation. Count each snapshot only once.
const sizes = new Map<string, number>()
let retainedFacts = 0

export function cursorSize(c: CursorState) {
  return (
    c.deferred.length +
    c.emitted.size +
    c.queue.length +
    c.visited.size +
    (c.stamps?.size ?? 0) +
    (c.snapshots?.size ?? 0) +
    (c.ignoreRules?.length ?? 0) +
    (c.windows ? [...c.windows.values()].reduce((sum, text) => sum + Math.ceil(text.length / 128), 0) : 0) +
    (c.graph?.reduce((n, f) => n + f.calls.length + f.imports.length + f.symbols.length, 0) ?? 0)
  )
}

export function makeCursorId(): string {
  return `c_${randomBytes(8).toString("hex")}`
}

export function saveCursor(state: CursorState): string {
  const size = cursorSize(state)
  if (size > MAX_FACTS) throw new CapacityError("Carto cursor capacity exceeded; narrow scope or use shards")
  takeCursor(state.id)
  cursors.set(state.id, state)
  sizes.set(state.id, size)
  retainedFacts += size
  while (cursors.size > MAX_CURSORS || (retainedFacts > MAX_FACTS && cursors.size > 1)) {
    takeCursor(cursors.keys().next().value)
  }
  return state.id
}

export function takeCursor(id: string | undefined): CursorState | undefined {
  if (id === undefined || !cursors.has(id)) return undefined
  const state = cursors.get(id)!
  retainedFacts -= sizes.get(id)!
  sizes.delete(id)
  cursors.delete(id)
  return state
}

export function peekCursor(id: string | undefined): CursorState | undefined {
  return id ? cursors.get(id) : undefined
}

export function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let used = 0
  let out = ""
  for (const ch of text) {
    const cost = Buffer.byteLength(ch, "utf8")
    if (used + cost > maxBytes) break
    out += ch
    used += cost
  }
  return out
}

export function compactRows(rows: string[]): string[] {
  if (rows.length < 2) return rows
  const paths = rows
    .map((r) => /^(?:D|H|R) ([^:]+?)(?::\d+|\/(?: directory)?$)/.exec(r)?.[1])
    .filter((p): p is string => Boolean(p))
  if (paths.length !== rows.length) return rows
  const dirs = paths.map((p) => {
    const slash = p.lastIndexOf("/")
    return slash >= 0 ? p.slice(0, slash + 1) : ""
  })
  const common = dirs.reduce((acc, d) => {
    let i = 0
    while (i < acc.length && i < d.length && acc[i] === d[i]) i++
    const cut = acc.slice(0, i)
    const slash = cut.lastIndexOf("/")
    return slash >= 0 ? cut.slice(0, slash + 1) : ""
  })
  if (!common || common.length < 4) return rows
  const stripped = rows.map((r) => r.replace(` ${common}`, " ./"))
  const header = `@ ${common}`
  const saved = (Buffer.byteLength(common) - 2) * rows.length
  return saved > Buffer.byteLength(header) + 1 ? [header, ...stripped] : rows
}
