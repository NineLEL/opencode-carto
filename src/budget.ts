import type { IgnoreRule } from "./glob"
import type { GraphFile } from "./graph"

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
  lineOffsets?: Map<string, number>
  retry?: string[]
  partial?: boolean
  graph?: GraphFile[]
  id: string
  queue: { path: string; directory: boolean; score: number }[]
  deferred: { file: string; text: string; score: number; conf?: "D" | "R" | "H"; line?: number; col?: number; symbol?: string; dir?: boolean; kind?: string; target?: string }[]
  emitted: Set<string>
  visited: Set<string>
  usedTotal: number
  dirs: number
  files: number
  ignoreRules?: IgnoreRule[]
  meta?: CursorMeta
}

const MAX_CURSORS = 64
const MAX_FACTS = 100_000
const cursors = new Map<string, CursorState>()
let seq = 0

export function makeCursorId(): string {
  seq = (seq + 1) & 0xfffffff
  return `c_${seq.toString(36)}`
}

export function saveCursor(state: CursorState): string {
  if (cursors.has(state.id)) cursors.delete(state.id)
  cursors.set(state.id, state)
  let facts = 0
  for (const c of cursors.values()) facts += c.deferred.length + c.emitted.size + (c.graph?.reduce((n,f) => n + f.calls.length + f.imports.length + f.symbols.length, 0) ?? 0)
  while (cursors.size > MAX_CURSORS || (facts > MAX_FACTS && cursors.size > 1)) {
    const oldest = cursors.keys().next().value
    if (oldest !== undefined) {
      const c = cursors.get(oldest)!
      facts -= c.deferred.length + c.emitted.size + (c.graph?.reduce((n,f) => n + f.calls.length + f.imports.length + f.symbols.length, 0) ?? 0)
      cursors.delete(oldest)
    }
  }
  return state.id
}

export function takeCursor(id: string | undefined): CursorState | undefined {
  if (!id || !cursors.has(id)) return undefined
  const state = cursors.get(id)!
  cursors.delete(id)
  return state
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
    .map(r => /^(?:D|H|R) ([^:\s]+)(?::\d+|\/)/.exec(r)?.[1])
    .filter((p): p is string => Boolean(p))
  if (paths.length !== rows.length) return rows
  const dirs = paths.map(p => {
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
  const stripped = rows.map(r => r.replace(` ${common}`, " ./"))
  return [`@ ${common}`, ...stripped]
}
