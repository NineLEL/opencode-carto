import { open, realpath } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { hashContent, type FileStamp } from "./cache"
import type { GraphFile, GraphHit } from "./graph"
import type { RawLspProvider } from "./lsp"

interface Discovery {
  provider: RawLspProvider
  intent: "references" | "callers"
  graph: GraphFile[]
  hits: Partial<GraphHit>[]
  authorize(action: "glob" | "read", path: string): Promise<void>
  signal: AbortSignal
  stamps: Map<string, FileStamp>
  symbol: string
  targetFile?: string
  exportedOnly: boolean
  kinds: Set<string>
}

type Position = { line: number; character: number }
type Range = { start: Position; end: Position }
type Location = { uri?: unknown; range?: Range; targetUri?: unknown; targetSelectionRange?: Range }
type Item = Location & { name?: string; selectionRange?: Range }
type Incoming = { from?: Item; fromRanges?: Range[] }

function pathOf(uri: unknown) {
  if (typeof uri !== "string" || !uri.startsWith("file:") || /[?#]/.test(uri)) return
  try {
    return fileURLToPath(uri)
  } catch {
    return
  }
}

// LSP columns count UTF-16 code units, as do JS string offsets. Require a
// complete identifier to reject stale columns, punctuation and partial matches.
const identifier = /[$_\p{ID_Start}][$\p{ID_Continue}]*/gu
function token(line: string | undefined, range: Range | undefined) {
  const start = range?.start,
    end = range?.end
  if (
    !line ||
    !start ||
    !end ||
    start.line !== end.line ||
    !Number.isSafeInteger(start.line) ||
    start.line < 0 ||
    !Number.isSafeInteger(start.character) ||
    !Number.isSafeInteger(end.character) ||
    start.character < 0 ||
    end.character <= start.character ||
    end.character > line.length
  )
    return
  const name = line.slice(start.character, end.character)
  if (
    !/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name) ||
    /[$\p{ID_Continue}]$/u.test(line.slice(0, start.character)) ||
    /^[$\p{ID_Continue}]/u.test(line.slice(end.character))
  )
    return
  return name
}

// Read only files already selected and authorized by traversal. Recheck the
// permission and content stamp on demand, including when resuming a cursor.
async function source(stamp: FileStamp, authorize: Discovery["authorize"], signal: AbortSignal) {
  const path = stamp.absPath
  if (stamp.size > Math.min(stamp.readLimit ?? 0, 1024 * 1024)) return
  signal.throwIfAborted()
  await authorize("glob", path)
  if ((await realpath(path)) !== path) return
  signal.throwIfAborted()
  await authorize("read", path)
  signal.throwIfAborted()
  const handle = await open(path, "r")
  const bytes = Buffer.alloc(stamp.size + 1)
  const { bytesRead } = await handle.read(bytes).finally(() => handle.close())
  if (bytesRead !== stamp.size) return
  const text = bytes.toString("utf8", 0, bytesRead)
  if (hashContent(text) === stamp.hash) return text.split(/\r?\n/)
}

function params(stamp: FileStamp, position: Position, symbol: string, signal: AbortSignal) {
  return {
    file: stamp.absPath,
    path: stamp.relPath,
    ...position,
    symbol,
    signal,
    position,
    textDocument: { uri: pathToFileURL(stamp.absPath).href },
  }
}

async function collect(input: Discovery, signal: AbortSignal): Promise<GraphHit[]> {
  const { provider, graph, stamps, intent, symbol, targetFile, authorize } = input
  const definition = provider.definition ?? provider.goToDefinition
  const references = provider.references ?? provider.findReferences
  if (!definition || !(intent === "callers" ? provider.incomingCalls : references)) return []
  const roots = graph
    .filter((f) => !targetFile || f.file === targetFile)
    .flatMap((f) =>
      f.symbols
        .filter((s) => s.name === symbol || s.name.split(".").at(-1) === symbol)
        .map((s) => ({ file: f.file, s })),
    )
  if (roots.length !== 1) return []
  const { file, s } = roots[0]
  if ((input.exportedOnly && !s.exported) || (input.kinds.size && !input.kinds.has(s.kind ?? "function"))) return []
  const root = stamps.get(file)
  if (!root) return []
  const lines = await source(root, authorize, signal)
  const name = s.name.split(".").at(-1)!
  const matches = [...(lines?.[s.line - 1] ?? "").matchAll(identifier)].filter((m) => m[0] === name)
  if (matches.length !== 1) return []
  const position = { line: s.line - 1, character: matches[0].index }
  const query = params(root, position, name, signal)
  const isRoot = (uri: unknown, range?: Range) =>
    pathOf(uri) === root.absPath &&
    range?.start?.line === position.line &&
    range.start.character === position.character &&
    token(lines?.[position.line], range) === name
  const candidates: Location[] = []
  signal.throwIfAborted()
  if (intent === "references" && references) {
    const result = await references.call(provider, { ...query, context: { includeDeclaration: false } })
    if (Array.isArray(result)) candidates.push(...result.slice(0, 128))
  } else if (provider.incomingCalls) {
    let item: Item | undefined
    if (provider.prepareCallHierarchy) {
      const prepared = await provider.prepareCallHierarchy(query)
      if (!Array.isArray(prepared) || prepared.length !== 1) return []
      item = prepared[0]
      if (item?.name !== name || !isRoot(item.uri, item.selectionRange)) return []
    }
    signal.throwIfAborted()
    const result = await provider.incomingCalls({ ...query, item })
    if (Array.isArray(result))
      for (const call of result.slice(0, 128) as Incoming[]) {
        if (!Array.isArray(call?.fromRanges)) continue
        for (const range of call.fromRanges.slice(0, 128 - candidates.length))
          candidates.push({ uri: call.from?.uri, range })
      }
  }
  const files = new Map([...stamps.values()].map((stamp) => [stamp.absPath, stamp]))
  const sources = new Map([[file, lines]])
  const key = (file: string, line: number, col: number) => JSON.stringify([file, line, col])
  const seen = new Set(input.hits.map((h) => key(h.file!, h.line!, h.col!)))
  const hits: GraphHit[] = []
  let probes = 0
  for (const location of candidates) {
    signal.throwIfAborted()
    const stamp = files.get(pathOf(location?.uri) ?? "")
    const range = location?.range
    if (!stamp || !range?.start || isRoot(location.uri, range)) continue
    const file = stamp.relPath,
      line = range.start.line + 1,
      col = range.start.character + 1
    const id = key(file, line, col)
    if (seen.has(id)) continue
    try {
      if (!sources.has(file)) {
        if (sources.size >= 16) continue
        sources.set(file, undefined)
        sources.set(file, await source(stamp, authorize, signal))
      }
      const local = token(sources.get(file)?.[line - 1], range)
      if (!local) continue
      seen.add(id)
      signal.throwIfAborted()
      if (++probes > 24) break
      const result = await definition.call(provider, params(stamp, range.start, local, signal))
      const target: Location = Array.isArray(result) ? (result.length === 1 ? result[0] : undefined) : result
      if (!target || !isRoot(target.targetUri ?? target.uri, target.targetSelectionRange ?? target.range)) continue
      const kind = intent === "callers" ? "calls" : "references"
      const destination = `${root.relPath}:${s.name}`
      hits.push({
        file,
        line,
        col,
        kind,
        conf: "R",
        symbol: local,
        target: destination,
        hop: 1,
        score: 90,
        text: `R ${file}:${line} lsp ${kind} ${destination}`,
      })
    } catch {
      signal.throwIfAborted()
    }
  }
  return hits
}

export async function discoverLsp(input: Discovery): Promise<GraphHit[]> {
  const deadline = new AbortController()
  const signal = AbortSignal.any([input.signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(), 400)
  try {
    if (signal.aborted) return []
    return await Promise.race([
      collect(input, signal),
      new Promise<GraphHit[]>((resolve) => signal.addEventListener("abort", () => resolve([]), { once: true })),
    ])
  } catch {
    return []
  } finally {
    clearTimeout(timer)
    deadline.abort()
  }
}
