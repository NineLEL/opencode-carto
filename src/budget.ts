export type BudgetPreset = "tiny" | "quick" | "normal" | "deep" | "full"

export const PRESETS: Record<BudgetPreset, { steps: number; bytes: number; rows: number }> = {
  tiny: { steps: 10, bytes: 384, rows: 6 },
  quick: { steps: 18, bytes: 576, rows: 10 },
  normal: { steps: 24, bytes: 768, rows: 12 },
  deep: { steps: 48, bytes: 1536, rows: 24 },
  full: { steps: 64, bytes: 2048, rows: 32 },
}

export interface CursorState {
  id: string
  queue: { path: string; directory: boolean; score: number }[]
  deferred: { file: string; text: string; score: number }[]
  emitted: Set<string>
  visited: Set<string>
  usedTotal: number
  dirs: number
  files: number
}

const MAX_CURSORS = 32
const cursors = new Map<string, CursorState>()
let seq = 0

export function makeCursorId(): string {
  seq = (seq + 1) & 0xfffffff
  return `c_${seq.toString(36)}`
}

export function saveCursor(state: CursorState): string {
  if (cursors.has(state.id)) cursors.delete(state.id)
  cursors.set(state.id, state)
  while (cursors.size > MAX_CURSORS) {
    const oldest = cursors.keys().next().value
    if (oldest !== undefined) cursors.delete(oldest)
  }
  return state.id
}

export function takeCursor(id: string | undefined): CursorState | undefined {
  if (!id || !cursors.has(id)) return undefined
  const state = cursors.get(id)!
  cursors.delete(id)
  return state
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
