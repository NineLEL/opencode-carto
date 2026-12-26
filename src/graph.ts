import { type ImportInfo, type DeclInfo } from "./scan"
import { native, type NativeCachedFileRef } from "./native"

export type SymbolInfo = {
  returnType?: string
  staticMember?: boolean
  end?: number
  name: string
  line: number
  exported: boolean
  default: boolean
  namedExport?: boolean
  referenced: boolean
  kind?: string
  aliases?: string[]
}
type Call = {
  event?: { receiver: string; event: string; listener: boolean; imported?: boolean }
  factory?: string
  annotated?: boolean
  staticAccess?: boolean
  className?: string
  propertyPath?: string[]
  name: string
  line: number
  col: number
  owner: string
  receiver?: string
  local?: string
  reference?: boolean
  construct?: boolean
}
export type GraphFile = {
  providers?: [string, string][]
  instances?: [string, string][]
  classes?: {
    name: string
    parent?: string
    exports: string[]
    contracts?: string[]
    fields?: [string, string][]
    interface?: boolean
  }[]
  defaultClass?: string
  file: string
  symbols: SymbolInfo[]
  calls: Call[]
  imports: (ImportInfo & { target?: string })[]
}
export type Parsed = { decls: [number, DeclInfo][]; graph: GraphFile }

const index = new Map<string, Parsed>()
// Keep a bounded working set of small parses across intent changes. A plain
// 256-entry LRU loses every hit on sequential scans just over its capacity.
const shared = new Map<string, Parsed>()
let retained = 0
const weight = (p: Parsed) =>
  1 + p.decls.length + p.graph.symbols.length + p.graph.calls.length + p.graph.imports.length
const rustKeys = new WeakMap<GraphFile, string>()

export function hydrateCachedGraph(key: string, graph: GraphFile, limit: number): void {
  if (!native.touchCachedFile(key)) {
    native.cacheGraphFile(key, graph, limit)
  }
  rustKeys.set(graph, key)
}

export function linkCachedGraph(target: GraphFile, source: GraphFile): void {
  const key = rustKeys.get(source)
  if (key) rustKeys.set(target, key)
}

export function cachedRefsFor(files: GraphFile[]): NativeCachedFileRef[] | undefined {
  const refs: NativeCachedFileRef[] = []
  for (const f of files) {
    const key = rustKeys.get(f)
    if (!key) return undefined
    refs.push({ key, file: f.file, targets: f.imports.map((imp) => imp.target ?? null) })
  }
  return refs
}

// Store only parsed facts, keyed by canonical file + content. Resolve imports again per request.
export function parseFile(key: string, file: string, lines: string[], content: string, cache: boolean, limit: number) {
  const cached = cache && (index.get(key) ?? (limit >= 256 && shared.get(key)))
  if (cached) {
    index.delete(key)
    index.set(key, cached)
    while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
    if (!native.touchCachedFile(key)) {
      native.cacheGraphFile(key, cached.graph, limit)
    }
    return { ...cached, reused: true, incomplete: false }
  }
  const raw = native.parseFileCached(key, file, lines, content, cache, limit)
  const result: Parsed = {
    decls: raw.decls.map((entry): [number, DeclInfo] => [entry.line, entry.decl]),
    graph: raw.graph,
  }
  if (
    cache &&
    !raw.incomplete &&
    result.decls.length + result.graph.calls.length + result.graph.imports.length <= 2048
  ) {
    rustKeys.set(result.graph, key)
    index.set(key, result)
    if (limit >= 256 && content.length <= 32768 && weight(result) <= 256) {
      shared.set(key, result)
      retained += weight(result)
      while (shared.size > 2048 || retained > 32768) {
        const oldest = shared.keys().next().value!
        retained -= weight(shared.get(oldest)!)
        shared.delete(oldest)
      }
    }
    while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
  }
  return { ...result, reused: raw.reused, incomplete: raw.incomplete }
}

export const graphIntents = [
  "references",
  "callers",
  "callees",
  "trace",
  "tests",
  "changed-impact",
  "cycles",
  "unused",
  "path",
  "call-tree",
  "module-path",
  "modules",
  "diagram",
  "boundaries",
  "health",
  "unused-exports",
  "definitions",
  "usages",
  "hierarchy",
  "implementations",
  "flow",
] as const
export type GraphIntent = (typeof graphIntents)[number]
export type GraphHit = {
  file: string
  line: number
  col?: number
  symbol: string
  text: string
  score: number
  conf: "H" | "R" | "D"
  kind: string
  target?: string
  hop?: number
}

export function analyze(
  files: GraphFile[],
  intent: GraphIntent | "dependents" | "impact",
  matches: (s: string) => boolean,
  depth: number,
  changed: Set<string>,
  wildcard: boolean,
  targetFile?: string,
  kinds = new Set<string>(),
  exportedOnly = false,
  options: { to?: string; toFile?: string; ranges?: Map<string, [number, number][]>; signal?: AbortSignal } = {},
): GraphHit[] {
  options.signal?.throwIfAborted()
  const changedArr = [...changed]
  const kindsArr = [...kinds]
  const ranges = options.ranges ? Object.fromEntries(options.ranges.entries()) : null
  const refs = cachedRefsFor(files)
  if (refs) {
    const fast = native.analyzeCached(
      refs,
      intent,
      matches,
      depth,
      changedArr,
      wildcard,
      targetFile ?? null,
      kindsArr,
      exportedOnly,
      options.to ?? null,
      options.toFile ?? null,
      ranges,
    )
    if (fast !== null) return fast
  }
  return native.analyzeGraph(
    files,
    intent,
    matches,
    depth,
    changedArr,
    wildcard,
    targetFile ?? null,
    kindsArr,
    exportedOnly,
    options.to ?? null,
    options.toFile ?? null,
    ranges,
  )
}
