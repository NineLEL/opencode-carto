import { detectFrameworkHits } from "./frameworks"
import { analyze, type GraphFile, type GraphHit, type SymbolInfo } from "./graph"
import { TEST_FILE } from "./git"

export type RelationshipProvider = (
  windows: Map<string, string>,
  graph: GraphFile[],
  matches: (s: string) => boolean,
  targetFile?: string,
) => GraphHit[]

interface ContextOptions {
  query: string
  depth: number
  targetFile?: string
  to?: string
  toFile?: string
  score: (name: string) => number
  kinds: Set<string>
  exportedOnly: boolean
  isEntryPath: (path: string) => boolean
  signal: AbortSignal
  relationships?: RelationshipProvider
}

type Root = { file: string; symbol: SymbolInfo; rank: number }
const storage = /(?:^|[./_:-])(?:storage|store|database|db|repository|persist|prisma)(?:$|[./_:-]|[A-Z])/u
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// Resolve roots against declarations, then delegate traversal to the same graph
// as explicit path/call-tree queries. Never infer calls from nearby text.
export function assembleContext(graph: GraphFile[], windows: Map<string, string>, opt: ContextOptions) {
  const roots: Root[] = []
  const symbols = new Map<string, SymbolInfo>()
  for (const { file, symbols: declarations } of graph) {
    opt.signal.throwIfAborted()
    for (const symbol of declarations) {
      symbols.set(`${file}:${symbol.name}`, symbol)
      if (opt.targetFile && file !== opt.targetFile) continue
      if (opt.exportedOnly && !symbol.exported) continue
      if (opt.kinds.size && !opt.kinds.has(symbol.kind?.toLowerCase() ?? "")) continue
      const weight = opt.query === "*" ? Number(opt.isEntryPath(file) && symbol.exported) : opt.score(symbol.name)
      if (!weight) continue
      const rank =
        weight * 10 +
        Number(symbol.name === opt.query) * 100 +
        Number(opt.isEntryPath(file)) * 4 +
        Number(symbol.exported) * 2 -
        Number(TEST_FILE.test(file)) * 10
      roots.push({ file, symbol, rank })
    }
  }
  roots.sort(
    (a, b) =>
      b.rank - a.rank ||
      compare(a.file, b.file) ||
      a.symbol.line - b.symbol.line ||
      compare(a.symbol.name, b.symbol.name),
  )
  const hits: GraphHit[] = []
  const root = roots[0]
  if (!root) return { hits, clipped: false, hint: undefined }
  const { file, symbol } = root
  const name = symbol.name
  const entry: GraphHit = {
    file,
    line: symbol.line,
    symbol: name,
    kind: "entry",
    conf: "D",
    score: 200,
    text: `D ${file}:${symbol.line} entry ${name}`,
  }
  hits.push(entry)
  const ambiguous = roots.filter((r) => r.symbol.name === name).length > 1
  if (ambiguous) {
    for (const alt of roots.filter((r) => r.symbol.name === name).slice(1, 4)) {
      hits.push({
        ...entry,
        file: alt.file,
        line: alt.symbol.line,
        score: 190,
        text: `D ${alt.file}:${alt.symbol.line} entry ${name}`,
      })
    }
    return { hits, clipped: false, hint: "Multiple entry declarations; narrow with targetFile or scope" }
  }

  const traverse = (intent: "path" | "call-tree" | "tests") =>
    analyze(graph, intent, (s) => s === name, opt.depth, new Set(), false, file, new Set(), false, {
      signal: opt.signal,
      to: opt.to,
      toFile: opt.toFile,
    })
  const edges = traverse(opt.to ? "path" : "call-tree")
  const tests = traverse("tests").filter((h) => h.kind === "tests" && h.hop === 1 && h.target === `${file}:${name}`)
  const bySite = (a: GraphHit, b: GraphHit) =>
    (a.hop ?? 1) - (b.hop ?? 1) ||
    b.score - a.score ||
    compare(a.file, b.file) ||
    a.line - b.line ||
    (a.col ?? 0) - (b.col ?? 0) ||
    compare(a.target ?? "", b.target ?? "")
  const reached = new Map<string, { hop: number; uncertain: boolean }>([
    [`${file}:${name}`, { hop: 0, uncertain: false }],
  ])
  let clipped = tests.length > 4
  for (const test of tests.sort(bySite).slice(0, 4)) hits.push({ ...test, score: 170 })
  let remaining = 16
  for (const edge of edges.sort(bySite)) {
    opt.signal.throwIfAborted()
    const parent = reached.get(`${edge.file}:${edge.symbol}`)
    if (!parent || !edge.target || ["references", "registers"].includes(edge.kind) || (edge.hop ?? 1) > opt.depth)
      continue
    if (!remaining--) {
      clipped = true
      break
    }
    const uncertain = parent.uncertain || edge.conf !== "R" || /dispatch|event|possible|declared|emits/i.test(edge.kind)
    const hop = edge.hop ?? parent.hop + 1
    const conf = uncertain ? "H" : "R"
    const kind = edge.kind === "calls" && storage.test(edge.target) ? "storage" : edge.kind
    const text = `${conf} ${edge.file}:${edge.line} hop=${hop} ${edge.symbol} ${kind}${uncertain ? "?" : ""} ${edge.target}`
    hits.push({ ...edge, conf, kind, hop, text, score: 180 - hop })
    if (!reached.has(edge.target)) reached.set(edge.target, { hop, uncertain })
  }

  // Keep relationship providers confined to the authorized corpus. A link must
  // originate within a reached declaration; never join on a bare file name.
  const links = opt.relationships?.(windows, graph, () => true) ?? []
  const routes = new Map<string, ReturnType<typeof detectFrameworkHits>>()
  let extra = 8
  for (const [id, state] of reached) {
    opt.signal.throwIfAborted()
    const declaration = symbols.get(id)
    if (!declaration) continue
    const path = id.slice(0, -declaration.name.length - 1)
    const window = windows.get(path)
    if (window === undefined) continue
    const contains = (line: number) => line >= declaration.line && line <= (declaration.end ?? declaration.line)
    if (!routes.has(path)) routes.set(path, detectFrameworkHits(path, window.split("\n"), "routes"))
    for (const route of routes.get(path)!) {
      if (!contains(route.line)) continue
      if (extra <= 0) {
        clipped = true
        break
      }
      extra--
      hits.push({
        file: path,
        line: route.line,
        kind: "route",
        symbol: declaration.name,
        hop: state.hop,
        conf: "H",
        text: `H ${path}:${route.line} route? ${route.label}`,
        score: 165,
      })
    }
    if (state.hop >= opt.depth) continue
    for (const link of links) {
      if (
        link.file !== path ||
        !contains(link.line) ||
        !link.target ||
        !windows.has(link.target) ||
        !["http", "prisma"].includes(link.kind)
      )
        continue
      if (extra <= 0) {
        clipped = true
        break
      }
      extra--
      const conf = state.uncertain ? "H" : link.conf
      hits.push({ ...link, conf, hop: state.hop + 1, score: 168 - state.hop, text: conf + link.text.slice(1) })
    }
  }
  const hint =
    opt.to && !edges.length
      ? "No resolved path to destination in this scan"
      : clipped
        ? "Context capped; narrow scope or targetFile"
        : undefined
  return { hits, clipped, hint }
}
