import { isTypeScriptLike, type ImportInfo, type DeclInfo } from "./scan"
import { native } from "./native"
import { parseTypeScript } from "./syntax"

export type SymbolInfo = {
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
  staticAccess?: boolean
  className?: string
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
  classes?: { name: string; parent?: string; exports: string[] }[]
  defaultClass?: string
  file: string
  symbols: SymbolInfo[]
  calls: Call[]
  imports: (ImportInfo & { target?: string })[]
}
export type Parsed = { decls: [number, DeclInfo][]; graph: GraphFile }
const index = new Map<string, Parsed>()

// Store only parsed facts, keyed by canonical file + content. Resolve imports again per request.
export function parseFile(key: string, file: string, lines: string[], content: string, cache: boolean, limit: number) {
  const cached = cache && index.get(key)
  if (cached) {
    index.delete(key)
    index.set(key, cached)
    return { ...cached, reused: true, incomplete: false }
  }
  if (isTypeScriptLike(file)) {
    const parsed = parseTypeScript(file, content)
    if (
      cache &&
      !parsed.incomplete &&
      parsed.decls.length + parsed.graph.calls.length + parsed.graph.imports.length <= 2048
    ) {
      index.set(key, parsed)
      while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
    }
    return { ...parsed, reused: false }
  }
  const raw = native.parseNonTsFile(file, lines, content)
  const result = {
    decls: raw.decls.map((entry): [number, DeclInfo] => [entry.line, entry.decl]),
    graph: raw.graph,
  }
  if (
    cache &&
    !raw.incomplete &&
    result.decls.length + result.graph.calls.length + result.graph.imports.length <= 2048
  ) {
    index.set(key, result)
    while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
  }
  return { ...result, reused: false, incomplete: raw.incomplete }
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
  const ranges = options.ranges ? Object.fromEntries(options.ranges.entries()) : null
  return native.analyzeGraph(
    files,
    intent,
    matches,
    depth,
    [...changed],
    wildcard,
    targetFile ?? null,
    [...kinds],
    exportedOnly,
    options.to ?? null,
    options.toFile ?? null,
    ranges,
  )
}
