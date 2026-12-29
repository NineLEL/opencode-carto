import { isTypeScriptLike, type ImportInfo, type DeclInfo } from "./scan"
import { native, type NativeCachedFileRef, type NativeDiskParseItem, type NativeTermMatcher } from "./native"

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
  test?: boolean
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

export function hydrateGraphFile(file: GraphFile): GraphFile {
  if (file.symbols.length || file.calls.length || file.classes?.length) return file
  if (typeof native.getCachedGraph !== "function") return file
  const key = rustKeys.get(file)
  if (!key) return file
  const full = native.getCachedGraph(key)
  if (!full) return file
  const hydrated: GraphFile = { ...full, file: file.file, imports: file.imports }
  rustKeys.set(hydrated, key)
  return hydrated
}

const slimCache = new Map<string, { imports: ImportInfo[]; incomplete: boolean }>()

export function parseFilesSlimBatch(
  items: { key: string; file: string; content: string }[],
  cache: boolean,
  limit: number,
): { graph: GraphFile; incomplete: boolean; reused: boolean }[] {
  if (!items.length) return []
  if (typeof native.parseFilesSlimBatch !== "function") {
    return items.map((item) => {
      const parsed = parseFile(
        item.key,
        item.file,
        isTypeScriptLike(item.file) ? [] : item.content.split("\n"),
        item.content,
        cache,
        limit,
      )
      return { graph: parsed.graph, incomplete: parsed.incomplete, reused: parsed.reused }
    })
  }
  const out: ({ graph: GraphFile; incomplete: boolean; reused: boolean } | undefined)[] = Array.from({
    length: items.length,
  })
  const misses: { idx: number; item: { key: string; file: string; content: string } }[] = []
  if (cache) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const hit = slimCache.get(item.key)
      if (hit && native.touchCachedFile(item.key)) {
        const graph: GraphFile = { file: item.file, symbols: [], calls: [], imports: hit.imports }
        rustKeys.set(graph, item.key)
        out[i] = { graph, incomplete: hit.incomplete, reused: true }
      } else {
        misses.push({ idx: i, item })
      }
    }
  } else {
    for (let i = 0; i < items.length; i++) misses.push({ idx: i, item: items[i] })
  }
  if (misses.length) {
    const raw = native.parseFilesSlimBatch(
      misses.map((m) => m.item),
      cache,
      limit,
    )
    for (let j = 0; j < misses.length; j++) {
      const { idx, item } = misses[j]
      const res = raw[j]
      if (res.cached) {
        const graph: GraphFile = { file: item.file, symbols: [], calls: [], imports: res.imports }
        rustKeys.set(graph, item.key)
        if (cache && !res.incomplete) {
          slimCache.set(item.key, { imports: res.imports, incomplete: false })
          const slimCap = limit >= 256 ? 4096 : Math.max(256, limit * 4)
          while (slimCache.size > slimCap) slimCache.delete(slimCache.keys().next().value!)
        }
        out[idx] = { graph, incomplete: res.incomplete, reused: res.reused }
      } else {
        const graph: GraphFile = res.graph ?? { file: item.file, symbols: [], calls: [], imports: res.imports }
        out[idx] = { graph, incomplete: res.incomplete, reused: res.reused }
      }
    }
  }
  return out as { graph: GraphFile; incomplete: boolean; reused: boolean }[]
}

export function setRustKey(target: GraphFile, key: string): void {
  rustKeys.set(target, key)
}

export function readAndParseSlimBatch(
  items: NativeDiskParseItem[],
  cache: boolean,
  limit: number,
): {
  ok: boolean
  stale: boolean
  binary: boolean
  truncated: boolean
  key: string
  hash: string
  size: number
  graph: GraphFile
  incomplete: boolean
  reused: boolean
}[] {
  if (!items.length) return []
  if (typeof native.readAndParseSlimBatch !== "function") {
    return items.map((item) => ({
      ok: false,
      stale: false,
      binary: false,
      truncated: false,
      key: "",
      hash: "",
      size: item.expectedSize,
      graph: { file: item.file, symbols: [], calls: [], imports: [] },
      incomplete: false,
      reused: false,
    }))
  }
  const raw = native.readAndParseSlimBatch(items, cache, limit)
  const out = Array.from({ length: items.length }) as {
    ok: boolean
    stale: boolean
    binary: boolean
    truncated: boolean
    key: string
    hash: string
    size: number
    graph: GraphFile
    incomplete: boolean
    reused: boolean
  }[]
  for (let i = 0; i < items.length; i++) {
    const r = raw[i]
    const graph: GraphFile = r.cached
      ? { file: items[i].file, symbols: [], calls: [], imports: r.imports }
      : (r.graph ?? { file: items[i].file, symbols: [], calls: [], imports: r.imports })
    if (r.cached && r.key) {
      rustKeys.set(graph, r.key)
      if (cache && !r.incomplete) {
        slimCache.set(r.key, { imports: r.imports, incomplete: false })
        const slimCap = limit >= 256 ? 4096 : Math.max(256, limit * 4)
        while (slimCache.size > slimCap) slimCache.delete(slimCache.keys().next().value!)
      }
    }
    out[i] = {
      ok: r.ok,
      stale: r.stale,
      binary: r.binary,
      truncated: r.truncated,
      key: r.key,
      hash: r.hash,
      size: r.size,
      graph,
      incomplete: r.incomplete,
      reused: r.reused,
    }
  }
  return out
}

const snapshotIds = new Map<string, number>()

export function getSnapshotId(files: GraphFile[]): { sig: string; id: number | undefined } | undefined {
  let sig = ""
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const key = rustKeys.get(f)
    if (!key) return undefined
    sig += key + "\x1d" + f.file
    for (let j = 0; j < f.imports.length; j++) sig += "\x1f" + (f.imports[j].target ?? "")
    sig += "\x1e"
  }
  return { sig, id: snapshotIds.get(sig) }
}

export function rememberSnapshotId(sig: string, id: number): void {
  snapshotIds.delete(sig)
  snapshotIds.set(sig, id)
  while (snapshotIds.size > 16) snapshotIds.delete(snapshotIds.keys().next().value!)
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
    result.decls.length + result.graph.calls.length + result.graph.imports.length <= 8192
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
  options: {
    to?: string
    toFile?: string
    ranges?: Map<string, [number, number][]>
    signal?: AbortSignal
    exactQuery?: string
    termMatcher?: NativeTermMatcher
  } = {},
): GraphHit[] {
  options.signal?.throwIfAborted()
  const changedArr = [...changed]
  const kindsArr = [...kinds]
  const ranges = options.ranges ? Object.fromEntries(options.ranges.entries()) : null
  const hasById = typeof native.analyzeCachedById === "function"
  const exact = options.exactQuery ?? null
  const tm = exact ? null : (options.termMatcher ?? null)
  const cb = hasById && (exact || tm) ? null : matches
  const snap = getSnapshotId(files)
  if (snap) {
    if (hasById && snap.id !== undefined) {
      const byId = native.analyzeCachedById!(
        snap.id,
        intent,
        cb,
        depth,
        changedArr,
        wildcard,
        targetFile ?? null,
        kindsArr,
        exportedOnly,
        options.to ?? null,
        options.toFile ?? null,
        ranges,
        exact,
        tm,
      )
      if (byId !== null) return byId
    }
    const refs = cachedRefsFor(files)
    if (refs) {
      const fast = hasById
        ? native.analyzeCached(
            refs,
            intent,
            cb,
            depth,
            changedArr,
            wildcard,
            targetFile ?? null,
            kindsArr,
            exportedOnly,
            options.to ?? null,
            options.toFile ?? null,
            ranges,
            exact,
            tm,
          )
        : native.analyzeCached(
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
      if (fast !== null) {
        if (Array.isArray(fast)) return fast
        rememberSnapshotId(snap.sig, fast.snapshotId)
        return fast.hits
      }
    }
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
