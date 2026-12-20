import { lstat, open, opendir, realpath } from "node:fs/promises"
import { join } from "node:path"
import {
  compactRows,
  makeCursorId,
  resolvePreset,
  saveCursor,
  peekCursor,
  sliceUtf8,
  takeCursor,
  type BudgetPreset,
  type CursorMeta,
} from "./budget"
import {
  hashContent,
  loadPersistentCache,
  savePersistentCache,
  cachesFor,
  type FileStamp,
  type PathSnapshot,
  type PersistedDecl,
  type PersistedFileEntry,
  type PersistedImport,
} from "./cache"
import { loadCartoConfig } from "./config"
import { CONFIG_FILE, detectFrameworkHits, WORKSPACE_FILE } from "./frameworks"
import { ERROR_ORIGIN, getChangedFiles, getCoChangedFiles, parseStackTrace, TEST_FILE } from "./git"
import { probeLspBridge, promoteHitsWithLsp, type LspBridge } from "./lsp"
import { compileGlob, isIgnoredByRules, matchesGlobs, normalizePosix, parseIgnoreLine, type IgnoreRule } from "./glob"
import { isCompanionFile } from "./resolve"
import { workspaceResolver } from "./workspace"
import { analyze, parseFile, type GraphFile, type GraphIntent } from "./graph"
import { scoreTerm, type MatchMode } from "./scan"

export type Intent =
  | GraphIntent
  | "understand"
  | "extend"
  | "debug"
  | "test"
  | "dependencies"
  | "dependents"
  | "related"
  | "exports"
  | "impact"
  | "error"
  | "changes"
  | "architecture"
  | "routes"
  | "config"

export interface Query {
  targetFile?: string
  depth?: number
  query: string
  scope?: string
  intent?: Intent
  zoom?: 0 | 1 | 2
  steps?: number
  bytes?: number
  ext?: string[]
  match?: MatchMode
  kind?: string[]
  exported?: boolean
  include?: string[]
  exclude?: string[]
  signatures?: boolean
  preset?: BudgetPreset
  cursor?: string
  offset?: number
  sample?: "head" | "tail"
  compact?: boolean
  stats?: boolean
  shards?: number
  format?: "default" | "pointer" | "json"
  peek?: number
  since?: string
  checkStale?: boolean
  adaptive?: boolean
  cochange?: boolean
}

export interface MapOptions {
  session?: string
  readOnly?: boolean
  lsp?: LspBridge
  hostContext?: unknown
  cacheDir?: string
}

type Candidate = { path: string; directory: boolean; score: number }
type Hit = {
  hop?: number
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
}
type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const ignored = /^(node_modules|vendor|dist|build|coverage|target|__pycache__|out|generated)$/i
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|rb|php|c|cc|cxx|cpp|h|hpp|cs|swift)$/i
const manifest =
  /^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|tsconfig\.json|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json)$/i
const entry = /(?:^|\/)(?:index|main|mod|app|server|bootstrap|cli|__main__)\./i
const safe = (name: string) =>
  /^(?:\.(?:github|opencode|config)|[\p{L}\p{N}_@()[\]+-][\p{L}\p{N}_.@()[\]+ -]{0,239})$/u.test(name) &&
  !ignored.test(name)
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const limit = (n: number | undefined, min: number, max: number, fallback: number) =>
  n !== undefined && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback
const graphIntents = new Set<Intent>([
  "references",
  "callers",
  "callees",
  "trace",
  "tests",
  "changed-impact",
  "cycles",
  "unused",
])
const validIntents = new Set<Intent>([
  ...graphIntents,
  "understand",
  "extend",
  "debug",
  "test",
  "dependencies",
  "dependents",
  "related",
  "exports",
  "impact",
  "error",
  "changes",
  "architecture",
  "routes",
  "config",
])

function formatHit(hit: Hit, format: Query["format"]): string {
  if (format !== "pointer") return hit.text
  const conf = hit.conf ?? (hit.text[0] === "D" || hit.text[0] === "R" ? hit.text[0] : "H")
  if (hit.dir) return `${conf} ${hit.file}/`
  const line = hit.line ?? 1
  const col = hit.col ? `:${hit.col}` : ""
  const sym = hit.symbol ? ` ${hit.symbol}` : ""
  return `${conf} ${hit.file}:${line}${col}${sym}`
}

function isCommentOrBlank(line: string): boolean {
  const trimmed = line.trim()
  return !trimmed || /^(?:\/\/|\/\*|\*|\*\/|#)/.test(trimmed)
}

function cleanSnippetLine(raw: string): string {
  // oxlint-disable-next-line no-control-regex -- remove terminal controls from snippets
  return raw.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").replace(/\s+$/, "")
}

function buildPeekLines(rawLines: string[], anchorLine: number, count: number, baseLine = 0): string[] {
  if (count <= 0 || !rawLines.length) return []
  const idx = Math.min(rawLines.length - 1, Math.max(0, anchorLine - 1))
  const chosen = new Set<number>([idx])
  let offset = 1
  while (chosen.size < count && offset <= count) {
    const before = idx - offset
    if (before >= 0 && !isCommentOrBlank(rawLines[before])) {
      chosen.add(before)
      if (chosen.size >= count) break
    }
    const after = idx + offset
    if (after < rawLines.length && !isCommentOrBlank(rawLines[after])) {
      chosen.add(after)
    }
    offset++
  }
  return [...chosen].sort((a, b) => a - b).map((i) => `  ${baseLine + i + 1}| ${cleanSnippetLine(rawLines[i] ?? "")}`)
}

function validateScope(raw: string | undefined): string[] | undefined {
  if ((raw?.length ?? 0) > 512) return undefined
  if (raw && (/^[a-zA-Z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\"))) return undefined
  const normalized = raw ? normalizePosix(raw).replace(/\/+$/, "") : ""
  const parts = normalized ? normalized.split("/") : []
  if (parts.length > 32 || !parts.every(safe)) return undefined
  return parts
}

async function snapshot(absPath: string): Promise<PathSnapshot> {
  const stat = await lstat(absPath).catch(() => undefined)
  if (!stat || stat.isSymbolicLink()) return { mtimeMs: -1, size: -1 }
  return { mtimeMs: stat.mtimeMs, size: stat.size }
}

function emitFooterFit(lines: string[], extra: string, maxBytes: number): boolean {
  const current = lines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, -1)
  if (current + Buffer.byteLength(extra, "utf8") + 1 <= maxBytes) {
    lines.push(extra)
    return true
  }
  return false
}

const SAMPLE_BYTES = 32 * 1024
const RELATION_BYTES = 128 * 1024
const WIDE_BYTES = 1024 * 1024

export async function map(root: string, input: Query, check: Authorize, signal: AbortSignal, options?: MapOptions) {
  signal.throwIfAborted()
  let denied: unknown
  const authorize: Authorize = async (action, path) => {
    signal.throwIfAborted()
    try {
      await check(action, path)
    } catch (e) {
      denied = e
      throw e
    }
  }
  const snapshotPath = async (path: string) => {
    await authorize("glob", path)
    return snapshot(path)
  }
  await authorize("glob", root)
  const base = await realpath(root)
  const { sessionFileCache, sessionStampStore, sessionNegativeLedger } = cachesFor(base, options?.session)
  const config = await loadCartoConfig(base, authorize, signal)
  const cacheEnabled = config.cache?.enabled !== false
  const useFileCache = cacheEnabled && !input.checkStale
  const maxCacheEntries = config.cache?.maxEntries ?? 256
  const maxAgeMs = config.cache?.maxAgeMs ?? 86_400_000
  const usePersistent =
    !options?.readOnly &&
    !options?.hostContext &&
    !options?.session &&
    cacheEnabled &&
    config.cache?.persistent === true
  sessionFileCache.configure(maxCacheEntries)
  sessionNegativeLedger.configure(maxCacheEntries)

  const resumed = peekCursor(input.cursor)
  const meta = resumed?.meta
  const format = input.format ?? meta?.format ?? "default"
  const stopEarly = (stop: string) => (format === "json" ? JSON.stringify({ stop, hits: [] }) : `STOP ${stop}`)
  if (
    input.cursor &&
    (!meta ||
      meta.base !== base ||
      meta.query !== input.query ||
      meta.session !== options?.session ||
      meta.config !== JSON.stringify(config))
  )
    return stopEarly("invalid_cursor")
  if (meta)
    for (const key of [
      "intent",
      "zoom",
      "depth",
      "match",
      "ext",
      "kind",
      "include",
      "exclude",
      "exported",
      "targetFile",
      "offset",
      "sample",
      "cochange",
      "signatures",
    ] as const) {
      if (
        input[key] !== undefined &&
        JSON.stringify(input[key]) !==
          JSON.stringify(meta[key] ?? (typeof input[key] === "boolean" ? false : undefined))
      )
        return stopEarly("invalid_cursor")
    }
  if (meta && input.scope !== undefined && input.scope.replace(/\\/g, "/").replace(/\/+$/, "") !== (meta.scope ?? ""))
    return stopEarly("invalid_cursor")
  if (resumed) {
    for (const [path, saved] of resumed.snapshots ?? []) {
      const current = await snapshotPath(path)
      if (current.mtimeMs !== saved.mtimeMs || current.size !== saved.size) return stopEarly("stale_cursor")
    }
    const reads = new Set(resumed.graph?.map((f) => f.file))
    for (const hit of resumed.deferred) {
      if (hit.dir) await authorize("glob", join(base, hit.file))
      else if (hit.symbol !== "stack") reads.add(hit.file)
    }
    for (const file of reads) {
      signal.throwIfAborted()
      await authorize("read", join(base, file))
    }
    if (input.checkStale)
      for (const stamp of resumed.stamps?.values() ?? []) {
        await authorize("read", stamp.absPath)
        if ((await realpath(stamp.absPath).catch(() => "")) !== stamp.absPath) return stopEarly("stale_cursor")
        const handle = await open(stamp.absPath, "r")
        const buffer = Buffer.alloc(Math.min(stamp.size, stamp.readLimit ?? SAMPLE_BYTES))
        const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
        if (hashContent(buffer.toString("utf8", 0, bytesRead)) !== stamp.hash) return stopEarly("stale_cursor")
      }
  }
  if (input.scope !== undefined && !validateScope(input.scope)) return stopEarly("invalid_scope")

  if (input.cursor && takeCursor(input.cursor) !== resumed) return stopEarly("invalid_cursor")

  const effectiveScopeInput = input.scope ?? meta?.scope
  const parts = validateScope(effectiveScopeInput)
  if (!parts) return stopEarly("invalid_scope")

  const rawPreset = input.preset ?? meta?.preset ?? config.preset
  const isAdaptive = Boolean(input.adaptive ?? meta?.adaptive) || rawPreset === "auto"
  const presetObj = resolvePreset(rawPreset)
  const ceilingSteps = limit(input.steps ?? meta?.steps, 1, 64, presetObj.steps)
  const ceilingBytes = limit(input.bytes ?? meta?.bytes, 128, 2048, presetObj.bytes)
  const ceilingRows =
    input.bytes !== undefined || input.steps !== undefined
      ? Math.max(presetObj.rows, Math.min(32, Math.ceil(ceilingBytes / 64)))
      : presetObj.rows

  const effectiveIntentRaw = input.intent ?? (meta?.intent as Intent | undefined) ?? "understand"
  const intent: Intent = validIntents.has(effectiveIntentRaw) ? effectiveIntentRaw : "understand"
  const zoom: 0 | 1 | 2 = input.zoom ?? meta?.zoom ?? 1
  const matchMode: MatchMode = input.match ?? (meta?.match as MatchMode | undefined) ?? "auto"
  const showSignatures = input.signatures ?? meta?.signatures ?? false
  const graphOnly = graphIntents.has(intent)
  const depth = limit(
    input.depth ?? meta?.depth,
    1,
    8,
    intent === "callers" || intent === "callees" || intent === "references" ? 1 : 3,
  )
  const peekLines = format === "pointer" ? 0 : limit(input.peek ?? meta?.peek, 0, 5, 0)
  const compact = input.compact ?? meta?.compact ?? false
  const showStats = input.stats ?? meta?.stats ?? false
  const cochangeOpt = input.cochange ?? meta?.cochange
  const rawExt = input.ext ?? meta?.ext
  const rawKind = input.kind ?? meta?.kind
  const rawInclude = input.include ?? meta?.include
  const rawExclude = input.exclude ?? meta?.exclude
  const exportedOnly = Boolean(input.exported ?? meta?.exported) || intent === "exports"
  const requestedShards = limit(input.shards, 1, 8, 1)

  const kinds = new Set((rawKind ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean))
  const includeList = (rawInclude ?? []).slice(0, 12)
  const excludeList = [...(config.exclude ?? []), ...(rawExclude ?? [])].slice(0, 24)
  const includeGlobs = includeList.map(compileGlob).filter((g): g is NonNullable<typeof g> => Boolean(g))
  const excludeGlobs = excludeList.map(compileGlob).filter((g): g is NonNullable<typeof g> => Boolean(g))
  const preferredDirs = new Set((config.preferredDirs ?? []).map((d) => d.replace(/\/+$/, "")))
  const customEntries = new Set((config.entryPoints ?? []).map((e) => e.toLowerCase()))

  const exts = new Set(
    (rawExt?.length ? rawExt : (config.languages ?? []))
      .map((e) => e.trim().replace(/^\./, "").toLowerCase())
      .filter((e) => /^[a-z0-9]{1,12}$/.test(e)),
  )
  const words = [
    ...new Set(
      input.query
        .slice(0, 200)
        .toLowerCase()
        .match(/[\p{L}\p{N}_$]+/gu),
    ),
  ]
  const terms = words.filter(
    (term) =>
      words.length === 1 || !/^(how|what|where|does|the|is|a|an|in|to|find|work|and|for|of|are|which)$/.test(term),
  )
  const wildcard = input.query.trim() === "*"
  const matchScore = (text: string) => {
    if (matchMode === "exact") return text === input.query.trim() ? 5 : 0
    if (!terms.length) return 0
    let total = 0
    for (const term of terms) total += scoreTerm(term, text, matchMode)
    return total
  }
  const matches = (text: string) => matchScore(text) > 0
  const reverse = intent === "impact" || (intent === "dependents" && zoom === 2 && !kinds.size && !exportedOnly)
  const useGraph = graphOnly || reverse
  const isRelIntent =
    graphOnly ||
    intent === "dependencies" ||
    intent === "dependents" ||
    intent === "related" ||
    intent === "exports" ||
    intent === "impact"
  const isBroadIntent =
    graphOnly ||
    intent === "dependents" ||
    intent === "impact" ||
    intent === "architecture" ||
    intent === "routes" ||
    intent === "dependencies" ||
    intent === "exports"

  const focus = {
    references: entry,
    callers: entry,
    callees: entry,
    trace: entry,
    tests: TEST_FILE,
    "changed-impact": entry,
    cycles: entry,
    unused: entry,
    understand: entry,
    debug: /error|fail|validat|guard|check/i,
    extend: /register|plugin|factory|interface|adapter/i,
    test: /test|spec|fixture|mock/i,
    dependencies: entry,
    dependents: entry,
    related: /test|spec|types|stories|mock|fixture/i,
    exports: entry,
    impact: /test|spec|service|handler/i,
    error: /error|fail|throw|catch|validat|guard|exception/i,
    changes: entry,
    architecture: /plugin|module|package|server|app|index|main/i,
    routes: /route|controller|endpoint|api|page|layout|url/i,
    config: /config|env|workspace|tsconfig|package/i,
  }[intent]

  const isEntryPath = (path: string) => {
    if (entry.test(path)) return true
    if (!customEntries.size) return false
    const slash = path.lastIndexOf("/")
    const baseName = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase()
    return customEntries.has(baseName)
  }
  const score = (path: string) =>
    matchScore(path) * 4 +
    (focus.test(path) ? 8 : 0) +
    (isEntryPath(path) ? 4 : 0) +
    (/^(src|lib|packages|app|cmd)$/.test(path) || preferredDirs.has(path) ? 10 : 0) -
    path.split("/").length
  const scopePath = parts.join("/")
  const offset = input.offset ?? meta?.offset ?? 0
  const reqOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
  const sample = input.sample ?? meta?.sample
  const sampleMode = sample === "tail" ? "tail" : "head"
  const wide = meta?.wide ?? (graphOnly || rawPreset === "deep" || rawPreset === "full")
  const readLimit =
    sample || reqOffset ? SAMPLE_BYTES : wide ? WIDE_BYTES : zoom === 2 || isRelIntent ? RELATION_BYTES : SAMPLE_BYTES

  const cursorMeta: CursorMeta = {
    session: options?.session,
    config: JSON.stringify(config),
    targetFile: input.targetFile ?? meta?.targetFile,
    preset: rawPreset,
    adaptive: isAdaptive,
    steps: input.steps ?? meta?.steps,
    bytes: input.bytes ?? meta?.bytes,
    base,
    query: input.query,
    depth,
    wide,
    sample,
    offset: reqOffset,
    scope: scopePath || undefined,
    intent,
    zoom,
    ext: rawExt ? [...rawExt] : undefined,
    match: matchMode,
    kind: rawKind ? [...rawKind] : undefined,
    exported: input.exported ?? meta?.exported,
    include: rawInclude ? [...rawInclude] : undefined,
    exclude: rawExclude ? [...rawExclude] : undefined,
    signatures: showSignatures || undefined,
    format: format !== "default" ? format : undefined,
    peek: peekLines || undefined,
    compact: compact || undefined,
    stats: showStats || undefined,
    cochange: cochangeOpt,
  }
  if (cursorMeta.targetFile && !validateScope(cursorMeta.targetFile)) return stopEarly("invalid_scope")

  let scope = base
  let singleFile = false
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted()
    scope = join(scope, part)
    await authorize("glob", scope)
    const stat = await lstat(scope).catch(() => undefined)
    if (!stat || stat.isSymbolicLink()) return stopEarly("invalid_scope")
    if (!stat.isDirectory()) {
      if (i !== parts.length - 1 || !stat.isFile()) return stopEarly("invalid_scope")
      singleFile = true
    }
  }

  const isNarrow = !isBroadIntent && terms.length <= 1 && (matchMode === "exact" || singleFile)
  let steps = ceilingSteps
  let bytes = ceilingBytes
  let maxRows = presetObj.rows
  if (isAdaptive) {
    if (isNarrow) {
      steps = Math.min(ceilingSteps, Math.max(4, Math.floor(ceilingSteps * 0.35)))
      bytes = Math.min(ceilingBytes, Math.max(256, Math.floor(ceilingBytes * 0.5)))
      maxRows = Math.min(ceilingRows, Math.max(4, Math.floor(ceilingRows * 0.5)))
    } else if (isBroadIntent) {
      steps = Math.min(ceilingSteps, Math.max(8, Math.floor(ceilingSteps * 0.6)))
      bytes = Math.min(ceilingBytes, Math.max(384, Math.floor(ceilingBytes * 0.65)))
      maxRows = Math.min(ceilingRows, Math.max(6, Math.floor(ceilingRows * 0.65)))
    } else {
      steps = Math.min(ceilingSteps, Math.max(6, Math.floor(ceilingSteps * 0.5)))
      bytes = Math.min(ceilingBytes, Math.max(320, Math.floor(ceilingBytes * 0.6)))
      maxRows = Math.min(ceilingRows, Math.max(6, Math.floor(ceilingRows * 0.6)))
    }
  }

  const persistentEntries: Map<string, PersistedFileEntry> = usePersistent
    ? await loadPersistentCache(base, maxAgeMs, maxCacheEntries, signal, options?.cacheDir)
    : new Map()
  let persistentDirty = false

  const stalePaths = new Set<string>()
  const checkStampStale = async (stamp: FileStamp, deepHashCheck: boolean): Promise<boolean> => {
    await authorize("glob", stamp.absPath)
    const stat = await lstat(stamp.absPath).catch(() => undefined)
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return true
    if (stat.mtimeMs !== stamp.mtimeMs || stat.size !== stamp.size) return true
    if (!deepHashCheck) return false
    try {
      await authorize("read", stamp.absPath)
      if ((await realpath(stamp.absPath)) !== stamp.absPath) return true
      const handle = await open(stamp.absPath, "r")
      const buffer = Buffer.alloc(Math.min(stamp.size, stamp.readLimit ?? SAMPLE_BYTES))
      try {
        const res = await handle.read(buffer, 0, buffer.length, 0)
        const slice = buffer.subarray(0, res.bytesRead)
        if (slice.includes(0)) return true
        return hashContent(slice.toString("utf8")) !== stamp.hash
      } finally {
        await handle.close()
      }
    } catch {
      if (denied) throw denied
      signal.throwIfAborted()
      return true
    }
  }
  const invalidateStaleStamp = (stamp: FileStamp) => {
    stalePaths.add(stamp.relPath)
    sessionFileCache.delete(stamp.absPath)
    sessionStampStore.invalidateFile(stamp.absPath)
    sessionNegativeLedger.invalidatePath(stamp.absPath)
    if (persistentEntries.delete(stamp.relPath)) persistentDirty = true
  }

  if (input.since) {
    const snap = sessionStampStore.getSnapshot(input.since, base)
    if (!snap) return stopEarly("invalid_stamp")
    if (snap) {
      for (const stamp of snap.files.values()) {
        signal.throwIfAborted()
        if (await checkStampStale(stamp, Boolean(input.checkStale))) {
          invalidateStaleStamp(stamp)
        }
      }
    }
  }
  if (input.checkStale) {
    for (const stamp of sessionStampStore.getFilesForScope(base, scopePath)) {
      if (stalePaths.has(stamp.relPath)) continue
      signal.throwIfAborted()
      if (await checkStampStale(stamp, true)) {
        invalidateStaleStamp(stamp)
      }
    }
  }

  const negKey = JSON.stringify([
    base,
    input.query.trim(),
    scopePath,
    intent,
    zoom,
    [...exts].sort(),
    matchMode,
    [...kinds].sort(),
    exportedOnly,
    [...includeList].sort(),
    [...excludeList].sort(),
    reqOffset,
    sampleMode,
    readLimit,
  ])

  const allowNegative = cacheEnabled && !isRelIntent && !reqOffset && !sample && intent !== "changes" && zoom !== 2
  if (
    allowNegative &&
    !resumed &&
    requestedShards === 1 &&
    !input.checkStale &&
    !input.since &&
    stalePaths.size === 0
  ) {
    if (await sessionNegativeLedger.checkNoMatch(negKey, signal, authorize)) {
      if (singleFile) await authorize("read", scope)
      const cachedLines = [`STOP no_matches 0/${steps} cached`]
      if (showStats) emitFooterFit(cachedLines, "STATS dirs=0 files=0 hits=0", bytes)
      return format === "json" ? stopEarly("no_matches") : cachedLines.join("\n")
    }
  }

  const hits: Hit[] = []
  const ignoreRules: IgnoreRule[] = resumed?.ignoreRules ? [...resumed.ignoreRules] : []
  const mappedFiles = new Map<string, FileStamp>(resumed?.stamps)
  const fileLines = new Map<string, string[]>()
  const lineOffsets = resumed?.lineOffsets ?? new Map<string, number>()
  const retry = new Set(resumed?.retry)
  const graph = resumed?.graph ?? []
  let reused = 0
  const negSnapshots = new Map<string, PathSnapshot>(resumed?.snapshots)
  const visitedDirsForSnap = new Set<string>()
  let used = 0
  let partial = resumed?.partial ?? false
  let widened = false

  const loadIgnore = async (dir: string, prefix: string, fileName = ".gitignore") => {
    const file = join(dir, fileName)
    negSnapshots.set(file, await snapshotPath(file))
    const stat = await lstat(file).catch(() => undefined)
    if (!stat?.isFile() || stat.isSymbolicLink()) return
    await authorize("read", file)
    try {
      if ((await realpath(file)) !== file) return
      const handle = await open(file, "r")
      const buffer = Buffer.alloc(65537)
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      if (bytesRead > 65536 || buffer.subarray(0, bytesRead).includes(0)) {
        partial = true
        return
      }
      for (const raw of buffer.toString("utf8", 0, bytesRead).split("\n")) {
        const rule = parseIgnoreLine(raw, prefix)
        if (rule) ignoreRules.push(rule)
      }
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }

  const eligible = (path: string, dir: boolean) =>
    !isIgnoredByRules(ignoreRules, path, dir) &&
    !matchesGlobs(excludeGlobs, path, dir) &&
    (dir ||
      ((!includeGlobs.length || matchesGlobs(includeGlobs, path, false)) &&
        (!exts.size || exts.has(path.split(".").pop()!.toLowerCase()))))
  if (!resumed)
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/")
      await loadIgnore(join(base, prefix), prefix)
      await loadIgnore(join(base, prefix), prefix, ".cartoignore")
      if (!eligible(parts.slice(0, i + 1).join("/"), !singleFile || i < parts.length - 1))
        return stopEarly("no_matches")
    }

  const filterSig = () =>
    JSON.stringify([
      intent,
      zoom,
      [...exts].sort(),
      [...includeList].sort(),
      [...excludeList].sort(),
      exportedOnly,
      [...kinds].sort(),
      matchMode,
      ignoreRules.map((r) => `${r.prefix}:${r.negate ? 1 : 0}:${r.dirOnly ? 1 : 0}:${r.regex.source}`),
    ])

  const resolveImport = workspaceResolver(
    base,
    async (action, path) => {
      await authorize(action, path)
      if (action === "read" && !negSnapshots.has(path)) negSnapshots.set(path, await snapshot(path))
    },
    signal,
  )
  const targetFile = cursorMeta.targetFile ?? (singleFile ? scopePath : undefined)
  const shouldCochange =
    intent !== "changes" &&
    (cochangeOpt === true || (cochangeOpt !== false && (intent === "related" || intent === "impact")))
  const cochangeTargets = targetFile ? [targetFile] : scopePath ? [scopePath] : terms
  const coChanged =
    !signal.aborted && steps > 1 && requestedShards === 1 && shouldCochange
      ? await getCoChangedFiles(base, cochangeTargets, signal, 50, !targetFile && !scopePath)
      : new Map<string, number>()

  const changedFiles =
    intent === "changes" || intent === "impact" || intent === "debug" || intent === "changed-impact"
      ? await getChangedFiles(base, signal, () => {
          if (intent === "changes" || intent === "changed-impact") partial = true
        })
      : new Set<string>()
  if (intent === "changes" && !resumed) {
    const loaded = new Set<string>()
    for (const path of changedFiles) {
      const components = validateScope(path)
      if (
        !components ||
        (scopePath && path !== scopePath && !path.startsWith(scopePath + "/")) ||
        (!wildcard && !matches(path))
      )
        continue
      let skip = false
      for (let i = 0; i < components.length; i++) {
        const prefix = components.slice(0, i).join("/")
        if (prefix && !eligible(prefix, true)) {
          skip = true
          break
        }
        if (!loaded.has(prefix)) {
          const dir = join(base, prefix)
          await authorize("glob", dir)
          if ((await realpath(dir).catch(() => dir)) !== dir) {
            skip = true
            break
          }
          await loadIgnore(dir, prefix)
          await loadIgnore(dir, prefix, ".cartoignore")
          loaded.add(prefix)
        }
      }
      if (skip || !eligible(path, false)) continue
      await authorize("glob", join(base, path))
      hits.push({ file: path, text: `D ${path}:1 changed`, score: 45, conf: "D", line: 1, symbol: "changed" })
    }
  }
  const stackFrames = intent === "error" || intent === "debug" ? parseStackTrace(input.query) : []
  for (const frame of stackFrames) {
    hits.push({
      file: frame.file,
      text: `H ${frame.file}:${frame.line} stack frame`,
      score: 90,
      conf: "H",
      line: frame.line,
      symbol: "stack",
    })
  }

  const visited = resumed?.visited ?? new Set<string>()
  const emitted = resumed?.emitted ?? new Set<string>()
  let dirCount = resumed?.dirs ?? 0
  let fileCount = resumed?.files ?? 0
  const queue: Candidate[] = resumed
    ? [...resumed.queue]
    : intent === "changes"
      ? []
      : [{ path: scopePath, directory: !singleFile, score: 0 }]
  const queueOrder = (a: Candidate, b: Candidate) => a.score - b.score || compare(b.path, a.path)
  queue.sort(queueOrder)
  if (resumed) for (const hit of resumed.deferred) hits.push(hit)
  const previousHits = new Set(hits)

  const expandDir = async (
    item: Candidate,
    recordHits: boolean,
  ): Promise<{ children: Candidate[]; produced: number; dirPartial: boolean; full: string }> => {
    const full = join(base, item.path)
    await authorize("glob", full)
    visitedDirsForSnap.add(full)
    let dirPartial = false
    const out: Candidate[] = []
    let produced = 0
    if ((await realpath(full)) !== full) {
      return { children: out, produced, dirPartial: true, full }
    }
    if (cacheEnabled && !resumed && recordHits) {
      const corridorKey = `${full}\0${filterSig()}`
      if (await sessionNegativeLedger.checkCorridor(corridorKey, signal, authorize)) {
        return { children: out, produced, dirPartial: false, full }
      }
    }
    dirCount++
    negSnapshots.set(full, await snapshot(full))
    let count = 0
    const children: { name: string; directory: boolean; file: boolean }[] = []
    let hasIgnore = false
    let hasCartoIgnore = false
    for await (const child of await opendir(full)) {
      signal.throwIfAborted()
      if (++count > 32768) {
        dirPartial = true
        break
      }
      if (child.name === ".gitignore" && !child.isSymbolicLink() && child.isFile()) {
        hasIgnore = true
        continue
      }
      if (child.name === ".cartoignore" && !child.isSymbolicLink() && child.isFile()) {
        hasCartoIgnore = true
        continue
      }
      if (
        (!safe(child.name) && !(intent === "config" && /^\.env(?:\.[\w-]+)?$/.test(child.name))) ||
        child.isSymbolicLink()
      )
        continue
      children.push({ name: child.name, directory: child.isDirectory(), file: child.isFile() })
    }
    if (hasIgnore) await loadIgnore(full, item.path, ".gitignore")
    if (hasCartoIgnore) await loadIgnore(full, item.path, ".cartoignore")
    for (const child of children) {
      const path = normalizePosix(item.path ? `${item.path}/${child.name}` : child.name)
      const directory = child.directory
      if (!eligible(path, directory)) continue
      const isConfig = !directory && child.file && (CONFIG_FILE.test(child.name) || child.name.startsWith(".env"))
      const isWorkspace = !directory && child.file && WORKSPACE_FILE.test(child.name)
      if (intent === "config" && isConfig) {
        if (recordHits) {
          hits.push({
            file: path,
            text: `D ${path}:1 config`,
            score: score(path) + 32,
            conf: "D",
            line: 1,
            symbol: "config",
          })
        }
        produced++
        continue
      }
      if (intent === "architecture" && isWorkspace) {
        if (recordHits) {
          hits.push({
            file: path,
            text: `D ${path}:1 workspace`,
            score: score(path) + 40,
            conf: "D",
            line: 1,
            symbol: "workspace",
          })
        }
        produced++
        continue
      }
      const isManifest = !directory && child.file && manifest.test(child.name)
      if (isManifest) {
        if (zoom === 0 || intent === "architecture" || intent === "config") {
          if (recordHits) {
            hits.push({
              file: path,
              text: `D ${path}:1 manifest`,
              score: score(path) + (intent === "architecture" ? 28 : 2),
              conf: "D",
              line: 1,
              symbol: "manifest",
            })
          }
          produced++
        }
        continue
      }
      if (!directory && (!child.file || !source.test(path) || /\.(min|generated)\./i.test(path))) continue
      const changedBoost = changedFiles.has(path) ? 20 : 0
      const coCount = !directory ? (coChanged.get(path) ?? 0) : 0
      const coBoost = coCount > 0 ? Math.min(30, coCount * 10) : 0
      const priority = score(path) + changedBoost + coBoost
      if (recordHits) {
        if (coCount > 0 && shouldCochange) {
          hits.push({
            file: path,
            text: `H ${path}:1 co-changed ${coCount}x`,
            score: priority + 32,
            conf: "H",
            line: 1,
            symbol: `co-changed:${coCount}x`,
          })
          produced++
        }
        if (intent === "changes" && !directory && changedFiles.has(path)) {
          hits.push({
            file: path,
            text: `D ${path}:1 changed`,
            score: priority + 45,
            conf: "D",
            line: 1,
            symbol: "changed",
          })
          produced++
        } else if (intent === "related" && !directory && targetFile && isCompanionFile(targetFile, path)) {
          hits.push({
            file: path,
            text: `R ${path}:1 companion ${targetFile}`,
            score: priority + 40,
            conf: "R",
            line: 1,
            symbol: targetFile,
          })
          produced++
        } else if (intent === "related" && !directory && !targetFile && terms.length && matches(path)) {
          hits.push({ file: path, text: `D ${path}:1 related candidate`, score: priority + 20, conf: "D", line: 1 })
          produced++
        } else if (
          zoom === 0 ||
          (!directory &&
            !isRelIntent &&
            !kinds.size &&
            !exportedOnly &&
            (matches(path) || (!terms.length && (entry.test(path) || focus.test(path)))))
        ) {
          const role = directory ? "/ directory" : entry.test(path) ? ":1 entry candidate" : ":1 source"
          const conf = directory || !entry.test(path) ? "D" : "H"
          hits.push({
            file: path,
            text: `${conf} ${path}${role}`,
            score: priority,
            conf,
            line: directory ? undefined : 1,
            dir: directory,
          })
          produced++
        }
      }
      if (directory || zoom > 0 || isRelIntent) {
        out.push({ path, directory, score: priority })
        produced++
      }
    }
    if (cacheEnabled && !resumed && recordHits && !dirPartial && produced === 0) {
      const snap = new Map<string, PathSnapshot>()
      snap.set(full, await snapshotPath(full))
      snap.set(join(full, ".gitignore"), await snapshotPath(join(full, ".gitignore")))
      snap.set(join(full, ".cartoignore"), await snapshotPath(join(full, ".cartoignore")))
      sessionNegativeLedger.setCorridor(`${full}\0${filterSig()}`, snap)
    }
    return { children: out, produced, dirPartial, full }
  }

  if (requestedShards > 1 && !resumed && intent !== "changes") {
    let shardCandidates: Candidate[] = []
    const expandedDirs = new Set<string>()
    if (singleFile) {
      shardCandidates = [{ path: scopePath, directory: false, score: 0 }]
    } else {
      const pending: Candidate[] = [{ path: scopePath, directory: true, score: 0 }]
      const maxExpand = Math.min(steps, requestedShards)
      while (pending.length && used < maxExpand && shardCandidates.length + pending.length < requestedShards) {
        signal.throwIfAborted()
        pending.sort((a, b) => b.score - a.score || compare(a.path, b.path))
        const dirItem = pending.shift()!
        if (expandedDirs.has(dirItem.path)) continue
        expandedDirs.add(dirItem.path)
        used++
        try {
          const res = await expandDir(dirItem, true)
          if (res.dirPartial) partial = true
          for (const child of res.children) {
            if (child.directory) pending.push(child)
            else shardCandidates.push(child)
          }
        } catch {
          if (denied) throw denied
          signal.throwIfAborted()
          partial = true
        }
      }
      shardCandidates.push(...pending)
    }
    if (!shardCandidates.length && !hits.length) {
      if (partial) return stopEarly("partial")
      if (allowNegative) {
        const snaps = new Map<string, PathSnapshot>()
        for (const d of visitedDirsForSnap) snaps.set(d, await snapshotPath(d))
        snaps.set(join(base, ".gitignore"), await snapshotPath(join(base, ".gitignore")))
        snaps.set(join(base, ".cartoignore"), await snapshotPath(join(base, ".cartoignore")))
        snaps.set(join(base, ".carto.json"), await snapshotPath(join(base, ".carto.json")))
        sessionNegativeLedger.setNoMatch(negKey, snaps)
      }
      const emptyLines = [`STOP no_matches ${used}/${steps}`]
      if (showStats) emitFooterFit(emptyLines, `STATS dirs=${dirCount} files=${fileCount} hits=0`, bytes)
      return format === "json" ? stopEarly("no_matches") : emptyLines.join("\n")
    }
    shardCandidates.sort((a, b) => compare(a.path, b.path))
    const shardCount = Math.min(requestedShards, Math.max(hits.length, shardCandidates.length))
    const baseSize = Math.floor(shardCandidates.length / shardCount)
    const rem = shardCandidates.length % shardCount
    const shardLines: string[] = []
    let idx = 0
    for (let s = 0; s < shardCount; s++) {
      const size = baseSize + (s < rem ? 1 : 0)
      const slice = shardCandidates.slice(idx, idx + size)
      idx += size
      const cid = makeCursorId()
      saveCursor({
        id: cid,
        queue: slice,
        deferred: hits.filter((_, index) => index % shardCount === s),
        partial,
        snapshots: new Map(negSnapshots),
        emitted: new Set<string>(),
        visited: new Set<string>(expandedDirs),
        usedTotal: used,
        dirs: dirCount,
        files: fileCount,
        ignoreRules: [...ignoreRules],
        meta: cursorMeta,
      })
      const partsLine = [`NEXT cursor=${cid}`, `shard=${s + 1}/${shardCount}`]
      if (scopePath) partsLine.push(`scope=${scopePath}`)
      shardLines.push(partsLine.join(" "))
    }
    return shardBrief(shardLines, shardCount)
  }

  function shardBrief(shardLines: string[], shardCount: number) {
    const cursor = makeCursorId()
    const save = (rest: string[]) =>
      saveCursor({
        id: cursor,
        briefs: rest,
        total: shardCount,
        queue: [],
        deferred: [],
        emitted: new Set(),
        visited: new Set(),
        usedTotal: used,
        dirs: dirCount,
        files: fileCount,
        meta: cursorMeta,
        partial,
      })
    if (format === "json") {
      const tokens = shardLines.map((line) => line.split(" ")[1].slice(7))
      for (let n = tokens.length; n >= 1; n--) {
        const more = n < tokens.length
        const out = JSON.stringify({
          stop: more ? "output" : partial ? "partial" : "complete",
          cursors: tokens.slice(0, n),
          shards: shardCount,
          cursor: more ? cursor : undefined,
        })
        if (Buffer.byteLength(out) > bytes) continue
        if (more) save(shardLines.slice(n))
        return out
      }
      return stopEarly("partial")
    }
    shardLines = shardLines.map((l) => l.split(" scope=")[0])
    const maxStopLine = `STOP output ${used}/${steps} clipped`
    const statsLine = showStats ? `STATS dirs=${dirCount} files=${fileCount} hits=${shardLines.length}` : ""
    const maxHeader = `SHARDS ${shardCount}/${shardCount}`
    const reserved =
      Buffer.byteLength(maxHeader, "utf8") +
      1 +
      Buffer.byteLength(maxStopLine, "utf8") +
      1 +
      Buffer.byteLength(`NEXT cursor=${cursor}\n`)
    let avail = Math.max(0, bytes - reserved)
    const picked: string[] = []
    let clippedShards = false
    for (const line of shardLines) {
      const cost = Buffer.byteLength(line, "utf8") + 1
      if (cost <= avail) {
        picked.push(line)
        avail -= cost
      } else {
        clippedShards = true
        break
      }
    }
    const header = clippedShards ? `SHARDS ${picked.length}/${shardCount}` : `SHARDS ${shardCount}`
    const stopStatus = clippedShards ? "output" : partial ? "partial" : "complete"
    const out = [header, ...picked, `STOP ${stopStatus} ${used}/${steps}${clippedShards ? " clipped" : ""}`]
    if (clippedShards) out.push(`NEXT cursor=${save(shardLines.slice(picked.length))}`)
    if (statsLine) emitFooterFit(out, statsLine, bytes)
    return out.join("\n")
  }
  if (resumed?.briefs) return shardBrief(resumed.briefs, resumed.total!)

  if (singleFile && coChanged.size > 0 && shouldCochange) {
    const rankedCo = [...coChanged.entries()].sort((a, b) => b[1] - a[1] || compare(a[0], b[0])).slice(0, 6)
    for (const [coPath, coCount] of rankedCo) {
      if (used >= steps) break
      signal.throwIfAborted()
      const coParts = validateScope(coPath)
      if (!coParts || !coParts.length) continue
      if (isIgnoredByRules(ignoreRules, coPath, false)) continue
      if (excludeGlobs.length && matchesGlobs(excludeGlobs, coPath, false)) continue
      if (includeGlobs.length && !matchesGlobs(includeGlobs, coPath, false)) continue
      if (exts.size > 0) {
        const dot = coPath.lastIndexOf(".")
        const ext = dot >= 0 ? coPath.slice(dot + 1).toLowerCase() : ""
        if (!exts.has(ext)) continue
      }
      const absCo = join(base, coPath)
      await authorize("glob", absCo)
      const stat = await lstat(absCo).catch(() => undefined)
      if (!stat?.isFile() || stat.isSymbolicLink()) continue
      await authorize("read", absCo)
      if ((await realpath(absCo)) !== absCo) continue
      hits.push({
        file: coPath,
        text: `H ${coPath}:1 co-changed ${coCount}x`,
        score: score(coPath) + Math.min(30, coCount * 10) + 32,
        conf: "H",
        line: 1,
        symbol: `co-changed:${coCount}x`,
      })
    }
  }

  const canUsePersistedMeta =
    usePersistent &&
    matchMode === "exact" &&
    !isRelIntent &&
    zoom <= 1 &&
    !showSignatures &&
    peekLines === 0 &&
    intent !== "routes" &&
    intent !== "architecture" &&
    intent !== "error" &&
    !input.checkStale

  while (queue.length) {
    if (used >= steps) {
      if (isAdaptive && steps < ceilingSteps) {
        const hHits = hits.filter((h) => h.conf === "H").length
        const clearExact =
          isNarrow &&
          hits.some((h) => h.kind === "decl" && h.symbol && terms.includes(h.symbol.toLowerCase())) &&
          queue.length < 6
        if (!clearExact && (isBroadIntent || queue.length >= 6 || hHits >= 4 || hits.length === 0)) {
          steps = Math.min(ceilingSteps, steps + Math.max(4, Math.ceil(ceilingSteps * 0.25)))
          bytes = Math.min(ceilingBytes, bytes + Math.max(128, Math.ceil(ceilingBytes * 0.25)))
          maxRows = Math.min(ceilingRows, maxRows + Math.max(4, Math.ceil(ceilingRows * 0.25)))
        } else {
          break
        }
      } else {
        break
      }
    }
    signal.throwIfAborted()
    const item = queue.pop()!
    if (visited.has(item.path)) continue
    visited.add(item.path)
    used++
    const full = join(base, item.path)
    if (item.directory) {
      try {
        const res = await expandDir(item, true)
        if (res.dirPartial) partial = true
        for (const child of res.children) queue.push(child)
        queue.sort(queueOrder)
        if (queue.length > 65536) {
          queue.splice(0, queue.length - 65536)
          partial = true
        }
      } catch {
        if (denied) throw denied
        signal.throwIfAborted()
        partial = true
      }
      continue
    }
    await authorize("read", full)
    try {
      if ((await realpath(full)) !== full) {
        partial = true
        continue
      }
      fileCount++
      const fromStart = reqOffset === 0 && sampleMode !== "tail"
      const statInfo =
        fromStart && (useFileCache || usePersistent) ? await lstat(full).catch(() => undefined) : undefined
      if (statInfo && statInfo.isFile() && !statInfo.isSymbolicLink()) {
        negSnapshots.set(full, { mtimeMs: statInfo.mtimeMs, size: statInfo.size })
      }
      // Only standard windows belong in the shared file and declaration caches.
      const canCache = fromStart && (readLimit === SAMPLE_BYTES || (statInfo && statInfo.size <= SAMPLE_BYTES))
      const persistedHit = canUsePersistedMeta && canCache && statInfo ? persistentEntries.get(item.path) : undefined
      if (
        persistedHit &&
        statInfo &&
        persistedHit.mtimeMs === statInfo.mtimeMs &&
        persistedHit.size === statInfo.size
      ) {
        if (cacheEnabled) {
          const stamp: FileStamp = {
            relPath: item.path,
            absPath: full,
            mtimeMs: statInfo.mtimeMs,
            size: statInfo.size,
            hash: persistedHit.hash,
          }
          mappedFiles.set(item.path, stamp)
          sessionStampStore.recordFile(base, stamp)
        }
        if (persistedHit.truncated) {
          if (!sample && !reqOffset && readLimit < WIDE_BYTES) retry.add(item.path)
          else partial = true
          hits.push({
            file: item.path,
            text: `H ${item.path}:1 truncated >32KB`,
            score: item.score - 20,
            conf: "H",
            line: 1,
          })
        }
        if (persistedHit.binary) continue
        for (const decl of persistedHit.decls) {
          if (exportedOnly && !decl.exported) continue
          if (kinds.size && !kinds.has(decl.kind.toLowerCase())) continue
          const weight = item.score
          const nameScore = matchScore(decl.name)
          const exactBonus = terms.includes(decl.name.toLowerCase()) ? 24 : 0
          if (
            nameScore > 0 ||
            (matchMode !== "exact" &&
              decl.exported &&
              (matches(item.path) || (!terms.length && entry.test(item.path)))) ||
            (!terms.length && decl.name === "main")
          ) {
            hits.push({
              file: item.path,
              text: `H ${item.path}:${decl.line} ${decl.kind} ${decl.name}`,
              score: weight + 10 + nameScore * 16 + exactBonus,
              conf: "H",
              line: decl.line,
              symbol: decl.name,
              kind: "decl",
            })
          }
        }
        continue
      }

      let content = ""
      let isTruncated = false
      let isBinary = false
      let contentHash = ""
      let fileMtimeMs = statInfo?.mtimeMs ?? 0
      let fileSize = statInfo?.size ?? 0
      const cached =
        useFileCache && canCache && statInfo ? sessionFileCache.get(full, statInfo.mtimeMs, statInfo.size) : undefined
      if (cached) {
        content = cached.content
        isTruncated = cached.truncated
        isBinary = cached.binary
        contentHash = cached.hash
      } else {
        const handle = await open(full, "r")
        try {
          const fstat = await handle.stat()
          fileMtimeMs = fstat.mtimeMs
          fileSize = fstat.size
          const clampedOffset = Math.min(reqOffset, Math.max(0, fileSize))
          const readPos = sampleMode === "tail" && fileSize > readLimit ? fileSize - readLimit : clampedOffset
          if (readPos) {
            // Count newlines in bounded chunks; never invent a coordinate for an unscanned prefix.
            if (readPos > 16 * WIDE_BYTES) {
              partial = true
              continue
            }
            const chunk = Buffer.alloc(Math.min(readPos, 65536))
            let count = 0
            for (let pos = 0; pos < readPos;) {
              signal.throwIfAborted()
              const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, readPos - pos), pos)
              if (!bytesRead) throw new Error("short prefix")
              for (let j = 0; j < bytesRead; j++) if (chunk[j] === 10) count++
              pos += bytesRead
            }
            lineOffsets.set(item.path, count)
          }
          const buffer = Buffer.alloc(Math.min(fileSize - readPos, readLimit))
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, readPos)
          isTruncated = fileSize > readPos + bytesRead || readPos > 0
          isBinary = buffer.subarray(0, bytesRead).includes(0)
          content = isBinary ? "" : buffer.toString("utf8", 0, bytesRead)
          contentHash = isBinary ? "" : hashContent(content)
          if (useFileCache && canCache) {
            sessionFileCache.set(full, {
              mtimeMs: fileMtimeMs,
              size: fileSize,
              hash: contentHash,
              content,
              truncated: isTruncated,
              binary: isBinary,
            })
          }
          negSnapshots.set(full, { mtimeMs: fileMtimeMs, size: fileSize })
        } finally {
          await handle.close()
        }
      }
      if (cacheEnabled && fromStart && !isBinary) {
        const stamp: FileStamp = {
          relPath: item.path,
          absPath: full,
          mtimeMs: fileMtimeMs,
          size: fileSize,
          hash: contentHash,
          readLimit,
        }
        mappedFiles.set(item.path, stamp)
        sessionStampStore.recordFile(base, stamp)
      }
      if (isTruncated) {
        if (!sample && !reqOffset && readLimit < WIDE_BYTES && !isBinary) retry.add(item.path)
        else partial = true
        hits.push({
          file: item.path,
          text: `H ${item.path}:1 truncated >${readLimit / 1024}KB`,
          score: item.score - 20,
          conf: "H",
          line: 1,
        })
      }
      if (isBinary) {
        if (usePersistent && canCache) {
          persistentEntries.set(item.path, {
            mtimeMs: fileMtimeMs,
            size: fileSize,
            hash: "",
            truncated: isTruncated,
            binary: true,
            updatedAt: Date.now(),
            decls: [],
            imports: [],
          })
          persistentDirty = true
        }
        continue
      }
      const rawLines = content.split("\n")
      if (peekLines > 0 && format !== "pointer") fileLines.set(item.path, rawLines)
      const parsed = parseFile(
        `${options?.session ?? ""}\0${base}\0${full}\0${contentHash}`,
        item.path,
        rawLines,
        content,
        cacheEnabled,
        maxCacheEntries,
      )
      if (parsed.incomplete && !retry.has(item.path)) partial = true
      if (parsed.reused) reused++
      const declLines = parsed.decls
      const fileGraph: GraphFile = { ...parsed.graph, imports: [] }
      if (useGraph) graph.push(fileGraph)
      const collectedDecls: PersistedDecl[] = []

      if (intent === "routes" || intent === "architecture") {
        for (const fh of detectFrameworkHits(item.path, rawLines, intent)) {
          if (!terms.length || matches(fh.label) || matches(item.path)) {
            hits.push({
              file: item.path,
              text: `H ${item.path}:${fh.line} ${fh.label}`,
              score: item.score + fh.scoreBoost + matchScore(fh.label) * 6,
              conf: "H",
              line: fh.line,
              symbol: fh.label,
            })
          }
        }
      }

      for (const [i, decl] of declLines) {
        const raw = rawLines[i]
        const line = raw.trim().slice(0, 512)
        if (usePersistent && canCache) {
          collectedDecls.push({ line: i + 1, kind: decl.kind, name: decl.name, exported: decl.exported })
        }
        if (graphOnly) continue
        if (exportedOnly && !decl.exported) continue
        if (kinds.size && !kinds.has(decl.kind.toLowerCase())) continue
        const weight = item.score + (focus.test(line) ? 6 : 0)
        const topLevel = raw === raw.trimStart() && (!/^(const|let|var)$/.test(decl.kind) || decl.exported)
        const nameScore = matchScore(decl.name)
        const exactBonus = terms.includes(decl.name.toLowerCase()) ? 24 : 0
        if (
          nameScore > 0 ||
          (intent === "exports" && wildcard) ||
          (matchMode !== "exact" && topLevel && (matches(item.path) || (!terms.length && entry.test(item.path)))) ||
          (!terms.length && decl.name === "main")
        ) {
          const detail = showSignatures && decl.signature ? ` — ${decl.signature}` : ""
          hits.push({
            file: item.path,
            text: `H ${item.path}:${i + 1} ${decl.kind} ${decl.name}${detail}`,
            score: weight + 10 + nameScore * 16 + exactBonus,
            conf: "H",
            line: i + 1,
            symbol: decl.name,
            kind: "decl",
          })
        }
      }

      const collectedImports: PersistedImport[] = []
      if (zoom === 2 || isRelIntent || intent === "error" || (usePersistent && canCache)) {
        const imports = parsed.graph.imports
        if (usePersistent && canCache) {
          for (const imp of imports.slice(0, 64)) {
            collectedImports.push({
              specifier: imp.specifier,
              line: imp.line,
              reexport: imp.reexport,
              aliases: imp.aliases,
            })
          }
        }
        if (zoom === 2 || isRelIntent || intent === "error") {
          const importLines = new Set(imports.map((imp) => imp.line - 1))
          for (const imp of imports) {
            const resolved = await resolveImport(item.path, imp.specifier)
            if (useGraph) fileGraph.imports.push({ ...imp, target: resolved })
            if (graphOnly) continue
            const relLabel = imp.reexport ? "re-exports" : "imports"
            if (intent === "dependencies") {
              if (
                !terms.length ||
                matches(item.path) ||
                matches(imp.specifier) ||
                (resolved ? matches(resolved) : false)
              ) {
                const target = resolved ?? imp.specifier
                const conf: "R" | "H" = resolved ? "R" : "H"
                const q = resolved ? "" : "?"
                hits.push({
                  file: item.path,
                  text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
                  score: item.score + (resolved ? 36 : 16) + matchScore(target) * 8,
                  conf,
                  line: imp.line,
                  symbol: target,
                  kind: "import",
                  target,
                })
              }
              continue
            }
            if (intent === "dependents") {
              const hitsTarget = cursorMeta.targetFile
                ? resolved === cursorMeta.targetFile
                : (targetFile && resolved === targetFile) ||
                  (terms.length > 0 &&
                    (matches(imp.specifier) ||
                      (resolved ? matches(resolved) : false) ||
                      (imp.aliases?.some(matches) ?? false)))
              if (hitsTarget) {
                const target = resolved ?? imp.specifier
                const conf: "R" | "H" = resolved ? "R" : "H"
                const q = resolved ? "" : "?"
                hits.push({
                  file: item.path,
                  text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
                  score: item.score + (resolved ? 40 : 20) + matchScore(target) * 8,
                  conf,
                  line: imp.line,
                  symbol: target,
                  kind: "import",
                  target,
                })
              }
              continue
            }
            if (intent === "exports") {
              if (
                imp.reexport &&
                (wildcard || matches(imp.specifier) || imp.aliases?.some(matches) || matches(item.path))
              ) {
                const target = resolved ?? imp.specifier
                const conf: "R" | "H" = resolved ? "R" : "H"
                const q = resolved ? "" : "?"
                hits.push({
                  file: item.path,
                  text: `${conf} ${item.path}:${imp.line} re-exports${q} ${target}`,
                  score: item.score + (resolved ? 32 : 18) + matchScore(target) * 8,
                  conf,
                  line: imp.line,
                  symbol: target,
                  kind: "import",
                  target,
                })
              }
              continue
            }
            if (intent === "related") {
              if (resolved && (!terms.length || matches(item.path) || matches(resolved))) {
                hits.push({
                  file: item.path,
                  text: `R ${item.path}:${imp.line} ${relLabel} ${resolved}`,
                  score: item.score + 28 + matchScore(resolved) * 6,
                  conf: "R",
                  line: imp.line,
                  symbol: resolved,
                  kind: "import",
                  target: resolved,
                })
              }
              continue
            }
            if (intent === "impact") {
              const hitsTarget = cursorMeta.targetFile
                ? resolved === cursorMeta.targetFile
                : (targetFile && resolved === targetFile) ||
                  (terms.length > 0 &&
                    (matches(imp.specifier) ||
                      (resolved ? matches(resolved) : false) ||
                      (imp.aliases?.some(matches) ?? false)))
              if (hitsTarget) {
                const target = resolved ?? imp.specifier
                const isTest = TEST_FILE.test(item.path)
                const conf: "R" | "H" = isTest ? "H" : resolved ? "R" : "H"
                const q = resolved ? "" : "?"
                hits.push({
                  file: item.path,
                  text: `${conf} ${item.path}:${imp.line} ${isTest ? "tests?" : relLabel + q} ${target}`,
                  score: item.score + (isTest ? 34 : resolved ? 40 : 20) + matchScore(target) * 8,
                  conf,
                  line: imp.line,
                  symbol: target,
                  kind: "import",
                  target,
                })
              }
              continue
            }
            if (
              !kinds.size &&
              !exportedOnly &&
              (!terms.length ||
                matches(imp.specifier) ||
                (imp.aliases?.some(matches) ?? false) ||
                matches(rawLines[imp.line - 1] ?? ""))
            ) {
              const target = resolved ?? imp.specifier
              const conf: "R" | "H" = resolved ? "R" : "H"
              const q = resolved ? "" : "?"
              hits.push({
                file: item.path,
                text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
                score: item.score + (resolved ? 22 : 12) + matchScore(imp.specifier) * 8,
                conf,
                line: imp.line,
                symbol: target,
                kind: "import",
                target,
              })
            }
          }
          const errors = new Set<number>()
          if (intent === "error") {
            for (let i = 0; i < rawLines.length; i++) {
              if (importLines.has(i)) continue
              const decl = declLines.get(i)
              const rawLine = rawLines[i].trim().slice(0, 512)
              if (!decl && ERROR_ORIGIN.test(rawLine) && (!terms.length || matches(rawLine))) {
                errors.add(i + 1)
                hits.push({
                  file: item.path,
                  text: `H ${item.path}:${i + 1} error origin`,
                  score: item.score + 36 + matchScore(rawLine) * 8,
                  conf: "H",
                  line: i + 1,
                  symbol: "error",
                })
              }
            }
          }
          if (
            (zoom === 2 && !isRelIntent && !kinds.size && !exportedOnly) ||
            intent === "error" ||
            (intent === "impact" && singleFile)
          ) {
            for (const { name, line, col, receiver, reference } of parsed.graph.calls) {
              if (reference) continue
              if (errors.has(line) || (intent === "impact" && !receiver)) continue
              const fnScore = matchScore(name)
              if (!fnScore) continue
              const exactBonus = terms.includes(name.toLowerCase()) ? 12 : 0
              const isTest = intent === "impact" && TEST_FILE.test(item.path)
              hits.push({
                file: item.path,
                line,
                col,
                symbol: name,
                kind: "call",
                conf: "H",
                text: `H ${item.path}:${line} ${isTest ? "tests?" : "calls?"} ${name}`,
                score: item.score + (receiver ? 12 : 24) + fnScore * 4 + exactBonus,
              })
            }
          }
        }
      }
      if (usePersistent && canCache && !parsed.incomplete) {
        persistentEntries.set(item.path, {
          mtimeMs: fileMtimeMs,
          size: fileSize,
          hash: contentHash,
          truncated: isTruncated,
          binary: false,
          updatedAt: Date.now(),
          decls: collectedDecls,
          imports: collectedImports,
        })
        persistentDirty = true
      }
    } catch {
      if (denied) throw denied
      signal.throwIfAborted()
      partial = true
    }
  }
  signal.throwIfAborted()

  if (useGraph && !queue.length && graph.length) {
    const graphMatch = matchMode === "exact" && graphOnly ? (s: string) => s === input.query.trim() : matches
    for (const edge of analyze(
      graph,
      intent as GraphIntent | "dependents" | "impact",
      graphMatch,
      depth,
      changedFiles,
      wildcard,
      cursorMeta.targetFile,
      kinds,
      exportedOnly,
    ))
      hits.push(edge)
  }
  if (!queue.length && retry.size) {
    widened = true
    cursorMeta.wide = true
    for (const path of retry) {
      visited.delete(path)
      queue.push({ path, directory: false, score: score(path) })
    }
    retry.clear()
  }
  for (const hit of hits) {
    const offset = lineOffsets.get(hit.file)
    if (previousHits.has(hit) || !offset || !hit.line || hit.text.includes(" truncated >")) continue
    hit.text = hit.text.replace(`${hit.file}:${hit.line}`, `${hit.file}:${hit.line + offset}`)
    hit.line += offset
  }
  const lspBridge = options?.lsp ?? probeLspBridge(options?.hostContext, authorize)
  if (lspBridge && hits.length > 0) {
    await promoteHitsWithLsp(base, hits, lspBridge, signal)
    signal.throwIfAborted()
  }

  if (isAdaptive && bytes < ceilingBytes) {
    const hCount = hits.filter((h) => h.conf === "H").length
    if (isBroadIntent || hits.length > maxRows || hCount >= 6) {
      bytes = ceilingBytes
      maxRows = ceilingRows
    }
  }

  const staleLines = [...stalePaths]
    .sort(compare)
    .slice(0, 4)
    .map((p) => `STALE ${p}`)
  const staleReserve = staleLines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0)
  const footerReserve = (showStats ? 96 : 56) + staleReserve
  let remaining = Math.max(40, bytes - footerReserve)
  let omitted = false

  const identity = (h: Hit) =>
    JSON.stringify([h.file, h.line, h.col, h.kind, h.symbol, h.target, h.hop, h.kind ? undefined : h.text])
  const ranked = [...new Map(hits.map((h) => [identity(h), h])).values()]
    .filter((h) => !emitted.has(identity(h)))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.conf === "R") - Number(a.conf === "R") ||
        compare(a.file, b.file) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        (a.col ?? 0) - (b.col ?? 0) ||
        compare(a.text, b.text),
    )
  const sorted = diversify(ranked, singleFile, maxRows)
  if (persistentDirty && usePersistent) {
    await savePersistentCache(base, persistentEntries, maxAgeMs, maxCacheEntries, signal, options?.cacheDir)
    // The atomic cache rename changes the root's directory timestamp.
    if (!options?.cacheDir && negSnapshots.has(base)) negSnapshots.set(base, await snapshotPath(base))
  }
  const continuation = (id: string, deferred: Hit[]) =>
    saveCursor({
      stamps: mappedFiles,
      snapshots: negSnapshots,
      id,
      queue,
      deferred,
      partial,
      graph: queue.length ? graph.filter((f) => visited.has(f.file)) : undefined,
      emitted,
      visited,
      lineOffsets,
      retry: [...retry],
      usedTotal: (resumed?.usedTotal ?? 0) + used,
      dirs: dirCount,
      files: fileCount,
      ignoreRules: [...ignoreRules],
      meta: cursorMeta,
    })
  if (format === "json") {
    const cursor = makeCursorId()
    const rows: object[] = []
    const pending: Hit[] = []
    let remaining = bytes - Buffer.byteLength(JSON.stringify({ stop: "partial", cursor, hits: [] }))
    for (const h of sorted) {
      const { file, line, col, kind, symbol, target, conf, hop } = h
      const row = {
        file,
        line,
        col,
        kind,
        symbol,
        target,
        conf,
        hop,
        detail: h.text.slice(2 + file.length).replace(/^:\d+\s*/, "") as string | undefined,
      }
      if (Buffer.byteLength(JSON.stringify(row)) > 1960) row.detail = undefined
      const cost = Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0)
      if (cost > remaining || rows.length >= maxRows) {
        pending.push(h)
        continue
      }
      remaining -= cost
      rows.push(row)
      emitted.add(identity(h))
    }
    const more = pending.length || queue.length
    const stop = widened
      ? "partial"
      : queue.length
        ? "steps"
        : partial
          ? "partial"
          : pending.length
            ? "output"
            : rows.length
              ? "complete"
              : "no_matches"
    const result: Record<string, unknown> = {
      stop,
      hits: rows,
      cursor: more ? continuation(cursor, pending) : undefined,
    }
    const append = (key: string, value: unknown) => {
      if (Buffer.byteLength(JSON.stringify({ ...result, [key]: value })) <= bytes) result[key] = value
    }
    if (pending.length && !rows.length) append("hint", bytes < 2048 ? "increase bytes" : "use pointer")
    if (stalePaths.size) append("stale", [...stalePaths])
    if (showStats)
      append("stats", {
        dirs: dirCount,
        files: fileCount,
        hits: sorted.length,
        returned: rows.length,
        reused,
        used,
        steps,
      })
    if (showStats)
      append("coverage", {
        traversal: queue.length ? "pending" : partial ? "partial" : "complete",
        resolution: "static",
        unresolved: graph.reduce((n, f) => n + f.imports.filter((i) => !i.target).length, 0),
      })
    if (cacheEnabled && mappedFiles.size) append("stamp", sessionStampStore.saveSnapshot(base, mappedFiles))
    return JSON.stringify(result)
  }
  const unemitted: Hit[] = []
  const selected: { hit: Hit; row: string }[] = []
  for (const hit of sorted) {
    const rowText = formatHit(hit, format)
    const cost = Buffer.byteLength(rowText, "utf8") + 1
    if (cost > remaining || selected.length >= maxRows) {
      omitted = true
      unemitted.push(hit)
      continue
    }
    emitted.add(identity(hit))
    selected.push({ hit, row: rowText })
    remaining -= cost
  }

  const rawRows = selected.map((s) => s.row)
  const displayRows = compact ? compactRows(rawRows) : rawRows
  const hasPrefixLine = compact && displayRows.length === rawRows.length + 1
  const prefixLine = hasPrefixLine ? displayRows[0] : undefined
  const coordRows = hasPrefixLine ? displayRows.slice(1) : displayRows

  const stop = widened
    ? "partial"
    : queue.length
      ? "steps"
      : partial
        ? "partial"
        : omitted
          ? "output"
          : coordRows.length
            ? "complete"
            : "no_matches"
  const stopLine = `STOP ${stop} ${used}/${steps}${omitted ? " clipped" : ""}`

  const fittedStale: string[] = []
  let footerBytes = Buffer.byteLength(stopLine, "utf8") + 1
  const coordBytes =
    (prefixLine ? Buffer.byteLength(prefixLine, "utf8") + 1 : 0) +
    coordRows.reduce((sum, r) => sum + Buffer.byteLength(r, "utf8") + 1, 0)
  let postReserve = coordBytes + footerBytes
  for (const sLine of staleLines) {
    const c = Buffer.byteLength(sLine, "utf8") + 1
    if (postReserve + c <= bytes) {
      fittedStale.push(sLine)
      postReserve += c
      footerBytes += c
    }
  }

  const footerExtras: string[] = []
  if (!selected.length && unemitted.length) {
    const hint = bytes < 2048 ? "HINT increase bytes" : "HINT use pointer or narrow scope"
    footerExtras.push(hint)
    postReserve += Buffer.byteLength(hint) + 1
  }
  if (showStats) {
    const statsLine = `STATS dirs=${dirCount} files=${fileCount} hits=${sorted.length}${graphOnly ? ` reused=${reused}` : ""}`
    const c = Buffer.byteLength(statsLine, "utf8") + 1
    if (postReserve + c <= bytes) {
      footerExtras.push(statsLine)
      postReserve += c
    }
  }
  if (queue.length || unemitted.length) {
    const cursorId = makeCursorId()
    continuation(cursorId, unemitted)
    const nextParts = [`NEXT cursor=${cursorId}`]
    if (scopePath) nextParts.push(`scope=${scopePath}`)
    const nextLine =
      postReserve + Buffer.byteLength(nextParts.join(" ")) + 1 <= bytes ? nextParts.join(" ") : nextParts[0]
    const c = Buffer.byteLength(nextLine, "utf8") + 1
    while (postReserve + c > bytes && footerExtras.length) postReserve -= Buffer.byteLength(footerExtras.pop()!) + 1
    while (postReserve + c > bytes && fittedStale.length) postReserve -= Buffer.byteLength(fittedStale.pop()!) + 1
    footerExtras.push(nextLine)
    postReserve += c
  }
  if (cacheEnabled && mappedFiles.size > 0) {
    const stampId = sessionStampStore.saveSnapshot(base, mappedFiles)
    const stampLine = `STAMP ${stampId}`
    const c = Buffer.byteLength(stampLine, "utf8") + 1
    if (postReserve + c <= bytes) {
      footerExtras.push(stampLine)
      postReserve += c
    }
  }

  const bodyLines: string[] = []
  if (prefixLine) bodyLines.push(prefixLine)
  let peekRemaining = peekLines > 0 && format !== "pointer" ? Math.max(0, bytes - (postReserve - 1)) : 0
  let peekStopped = false
  for (let i = 0; i < coordRows.length; i++) {
    bodyLines.push(coordRows[i])
    if (peekStopped || peekLines <= 0 || peekRemaining <= 0) continue
    const hit = selected[i].hit
    if (hit.line && !fileLines.has(hit.file) && mappedFiles.has(hit.file)) {
      const stamp = mappedFiles.get(hit.file)!
      await authorize("read", stamp.absPath)
      if ((await realpath(stamp.absPath).catch(() => "")) !== stamp.absPath) return stopEarly("stale_cursor")
      const handle = await open(stamp.absPath, "r")
      const buffer = Buffer.alloc(Math.min(stamp.size, stamp.readLimit ?? SAMPLE_BYTES))
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      const text = buffer.toString("utf8", 0, bytesRead)
      if (hashContent(text) !== stamp.hash) return stopEarly("stale_cursor")
      fileLines.set(hit.file, text.split("\n"))
    }
    const srcLines = hit.line ? fileLines.get(hit.file) : undefined
    if (!srcLines || !hit.line) continue
    const baseLine = lineOffsets.get(hit.file) ?? 0
    const snippets = buildPeekLines(srcLines, hit.line - baseLine, peekLines, baseLine)
    for (const snip of snippets) {
      const cost = Buffer.byteLength(snip, "utf8") + 1
      if (cost <= peekRemaining) {
        bodyLines.push(snip)
        peekRemaining -= cost
      } else if (peekRemaining >= 20) {
        const clipped = `${sliceUtf8(snip, peekRemaining - 4)}...`
        const clippedCost = Buffer.byteLength(clipped, "utf8") + 1
        if (clippedCost <= peekRemaining) {
          bodyLines.push(clipped)
          peekRemaining -= clippedCost
        }
        peekStopped = true
        break
      } else {
        peekStopped = true
        break
      }
    }
  }

  const lines = [...bodyLines, ...fittedStale, stopLine, ...footerExtras]
  if (Buffer.byteLength(lines.join("\n"), "utf8") > bytes) {
    while (lines.length > 1 && Buffer.byteLength(lines.join("\n"), "utf8") > bytes) {
      const snipIdx = lines.findIndex((l) => l.startsWith("  "))
      if (snipIdx >= 0) {
        lines.splice(snipIdx, 1)
        continue
      }
      if (footerExtras.length > 0) {
        const dropped = footerExtras.pop()!
        const dIdx = lines.lastIndexOf(dropped)
        if (dIdx >= 0) lines.splice(dIdx, 1)
        continue
      }
      if (fittedStale.length > 0) {
        const dropped = fittedStale.pop()!
        const dIdx = lines.lastIndexOf(dropped)
        if (dIdx >= 0) lines.splice(dIdx, 1)
        continue
      }
      const stopIdx = lines.indexOf(stopLine)
      if (stopIdx > 0) lines.splice(stopIdx - 1, 1)
      else break
    }
  }

  if (stop === "no_matches" && allowNegative && !resumed && negSnapshots.size <= 128) {
    for (const d of visitedDirsForSnap) {
      if (!negSnapshots.has(d)) negSnapshots.set(d, await snapshotPath(d))
      negSnapshots.set(join(d, ".gitignore"), await snapshotPath(join(d, ".gitignore")))
      negSnapshots.set(join(d, ".cartoignore"), await snapshotPath(join(d, ".cartoignore")))
    }
    negSnapshots.set(join(base, ".gitignore"), await snapshotPath(join(base, ".gitignore")))
    negSnapshots.set(join(base, ".cartoignore"), await snapshotPath(join(base, ".cartoignore")))
    negSnapshots.set(join(base, ".carto.json"), await snapshotPath(join(base, ".carto.json")))
    if (negSnapshots.size <= 128) {
      sessionNegativeLedger.setNoMatch(negKey, negSnapshots)
    }
  }

  return lines.join("\n")
}

function diversify(hits: Hit[], single: boolean, limit: number) {
  if (single) return hits
  const files = new Map<string, number>(),
    dirs = new Map<string, number>()
  const first: Hit[] = [],
    later: Hit[] = []
  for (const hit of hits) {
    const dir = hit.file.includes("/") ? hit.file.split("/")[0] : ""
    const f = files.get(hit.file) ?? 0,
      d = dirs.get(dir) ?? 0
    if (f >= 3 || d >= Math.max(4, Math.ceil(limit / 2))) {
      later.push(hit)
      continue
    }
    files.set(hit.file, f + 1)
    dirs.set(dir, d + 1)
    first.push(hit)
  }
  return first.concat(later)
}
