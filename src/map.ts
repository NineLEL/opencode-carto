import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs"
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import {
  compactRows,
  CapacityError,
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
import { loadCartoConfig, type CartoConfig } from "./config"
import { CONFIG_FILE, detectFrameworkHits, ENTRY_FILE, WORKSPACE_FILE } from "./frameworks"
import { getChangedFiles, getCoChangedFiles, parseStackTrace, TEST_FILE } from "./git"
import { probeLspBridge, promoteHitsWithLsp, type LspBridge } from "./lsp"
import { discoverLsp } from "./lsp-discovery"
import { normalizePosix, parseIgnoreLine, type IgnoreRule } from "./glob"
import { isCompanionFile } from "./resolve"
import { hasBatchNative, hasFastDiskNative, native } from "./native"
import { workspaceResolver } from "./workspace"
import {
  analyze,
  hydrateCachedGraph,
  hydrateGraphFile,
  linkCachedGraph,
  parseFile,
  parseFilesSlimBatch,
  readAndParseSlimBatch,
  setRustKey,
  graphIntents as graphNames,
  type GraphFile,
  type GraphIntent,
} from "./graph"
import { semanticIntents, semanticReport } from "./semantic"
import { projectTemplate } from "./templates"
import { assembleContext, type RelationshipProvider } from "./context"
import { isTypeScriptLike, scoreTerm, addConceptDocs, conceptScores, type ConceptDoc, type MatchMode } from "./scan"
import { relationshipHits, relationshipIntent } from "./relationships"
import { symbolHistory } from "./git"
import { comparison, reviewDiff, testLinks, type Comparison } from "./review"
import { factStore, type IndexStorage } from "./facts"

export type Intent =
  | "context"
  | "history"
  | "concept"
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
  from?: string
  to?: string
  toFile?: string
  includeTests?: boolean
  expression?: string
  strict?: boolean
  changedOnly?: boolean
  baseRef?: string
  lsp?: boolean
  explain?: boolean
  targetFile?: string
  depth?: number
  query: string
  scope?: string
  intent?: Intent | "exact"
  zoom?: 0 | 1 | 2
  steps?: number
  bytes?: number
  minBytes?: number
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
  relationshipHits?: RelationshipProvider
  indexStorage?: IndexStorage
  session?: string
  readOnly?: boolean
  lsp?: LspBridge
  hostContext?: unknown
  cacheDir?: string
  defaultBytes?: number
  defaultJsonBytes?: number
  defaultIncludeTests?: boolean
  defaultPeek?: number
  checkMany?: (action: "read" | "glob", paths: string[]) => Promise<void>
}

type Candidate = { path: string; directory: boolean; score: number; offset?: number; priority?: number }
type Hit = {
  expectedFile?: string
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

const source =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|rb|php|c|cc|cxx|cpp|h|hpp|cs|swift|dart|scala|luau?|gd|exs?|vue|svelte)$/i
const manifest =
  /^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|tsconfig\.json|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json|project\.godot|wally\.toml|pesde\.toml|default\.project\.json)$/i
const entry = ENTRY_FILE
const safe = (name: string) => native.isSafeName(name)
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const limit = (n: number | undefined, min: number, max: number, fallback: number) =>
  n !== undefined && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback
const graphIntents = new Set<Intent>([...graphNames, "context"])
export const validIntents = new Set<Intent>([
  "history",
  "concept",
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
  return native.formatHit(hit, format ?? null)
}

function buildPeekLines(rawLines: string[], anchorLine: number, count: number, baseLine = 0): string[] {
  return native.buildPeekLines(rawLines, anchorLine, count, baseLine)
}

function validateScope(raw: string | undefined): string[] | undefined {
  return native.validateScope(raw ?? null) ?? undefined
}

async function snapshot(absPath: string, checkEntries = false): Promise<PathSnapshot> {
  const stat = lstatSync(absPath, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink()) return { mtimeMs: -1, size: -1 }
  const stamp: PathSnapshot = { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs }
  if (checkEntries && stat.isDirectory()) {
    // Multiple changes can share a directory timestamp. A recreated file was
    // absent during discovery, so there is no file stamp to recheck for it.
    const entries = await readdir(absPath, { withFileTypes: true })
    stamp.entries = hashContent(
      JSON.stringify(
        entries
          .map((e) => [e.name, e.isDirectory(), e.isFile(), e.isSymbolicLink()])
          .sort(([a], [b]) => compare(String(a), String(b))),
      ),
    )
  }
  return stamp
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

import { ambiguity, needsSymbol, nextStep, prepareQuery } from "./questions"

const FAST_GRAPH_INTENTS = new Set<Intent>([
  "callers",
  "trace",
  "dependents",
  "references",
  "callees",
  "call-tree",
  "tests",
])

type StatWarmEntry = {
  mtimeMs: number
  size: number
  ctimeMs: number
  key: string
  hash: string
  readLimit: number
  graph: GraphFile
}

const statWarmSessions = new Map<string, Map<string, StatWarmEntry>>()
function statWarmFor(base: string, session: string | undefined) {
  const id = `${session ?? ""}\0${base}`
  let map = statWarmSessions.get(id)
  if (!map) {
    map = new Map()
    statWarmSessions.set(id, map)
    while (statWarmSessions.size > 16) statWarmSessions.delete(statWarmSessions.keys().next().value!)
  }
  return map
}

export async function map(root: string, input: Query, check: Authorize, signal: AbortSignal, options?: MapOptions) {
  if (input.intent === "exact") input = { ...input, intent: "understand", match: "exact" }
  const { query: originalQuery, match: explicitMatch, intent: originalIntent } = input
  // Keep the same snapshot across asynchronous setup, even if another request consumes it.
  const resumed = peekCursor(input.cursor)
  input = prepareQuery(input, resumed?.meta)
  const requestedFormat = input.format ?? resumed?.meta?.format
  try {
    const started = performance.now()
    let permissions = 0
    signal.throwIfAborted()
    let denied: unknown
    const authorize: Authorize = async (action, path) => {
      signal.throwIfAborted()
      try {
        permissions++
        await check(action, path)
      } catch (e) {
        denied = e
        throw e
      }
      signal.throwIfAborted()
    }
    await authorize("glob", root)
    const base = realpathSync(root)
    const config = await loadCartoConfig(base, authorize, signal)
    const cacheEnabled = config.cache?.enabled !== false
    const usePersistent =
      !options?.readOnly &&
      !options?.hostContext &&
      !options?.session &&
      cacheEnabled &&
      config.cache?.persistent === true
    const fastIntent = input.intent ?? "understand"
    if (
      hasFastDiskNative() &&
      !resumed &&
      !input.cursor &&
      !input.since &&
      !input.checkStale &&
      (!input.shards || input.shards <= 1) &&
      requestedFormat !== "json" &&
      !input.compact &&
      !input.stats &&
      !input.explain &&
      input.lsp !== true &&
      !options?.lsp &&
      !options?.hostContext &&
      input.offset === undefined &&
      input.sample === undefined &&
      !input.adaptive &&
      (input.preset ?? config.preset) !== "auto" &&
      !input.changedOnly &&
      input.baseRef === undefined &&
      !input.cochange &&
      !input.include?.length &&
      !input.exclude?.length &&
      !input.ext?.length &&
      !input.kind?.length &&
      !input.exported &&
      cacheEnabled &&
      !usePersistent &&
      !options?.indexStorage &&
      !options?.relationshipHits &&
      (input.peek === undefined || input.peek === 0) &&
      !options?.defaultPeek &&
      fastIntent !== "exact" &&
      FAST_GRAPH_INTENTS.has(fastIntent) &&
      (fastIntent !== "dependents" || input.zoom === 2) &&
      input.query.trim().length > 0 &&
      input.query.trim() !== "*" &&
      !config.exclude?.length &&
      !config.preferredDirs?.length &&
      !config.entryPoints?.length &&
      !config.languages?.length
    ) {
      const fast = await fastGraphMap(base, input, config, authorize, signal, options, explicitMatch)
      if (fast !== undefined) return fast
    }
    return await mapFull(
      base,
      input,
      originalQuery,
      explicitMatch,
      originalIntent,
      resumed,
      requestedFormat,
      started,
      () => permissions,
      (n) => {
        permissions += n
      },
      () => denied,
      authorize,
      config,
      signal,
      options,
    )
  } catch (error) {
    if (!(error instanceof CapacityError)) throw error
    return requestedFormat === "json"
      ? JSON.stringify({ stop: "partial", hits: [], hint: "capacity: narrow scope or use shards" })
      : "STOP partial\nHINT capacity: narrow scope or use shards"
  }
}

async function fastGraphMap(
  base: string,
  input: Query,
  config: CartoConfig,
  authorize: Authorize,
  signal: AbortSignal,
  options: MapOptions | undefined,
  explicitMatch: MatchMode | undefined,
): Promise<string | undefined> {
  if (input.scope !== undefined && !validateScope(input.scope)) return undefined
  if (input.targetFile && !validateScope(input.targetFile)) return undefined
  if (needsSymbol(input)) return undefined
  const parts = validateScope(input.scope ?? "")
  if (!parts) return undefined
  const scopePath = parts.join("/")
  const scope = parts.length ? join(base, ...parts) : base
  if (parts.length) await authorize("glob", scope)
  const scopeStat = lstatSync(scope, { throwIfNoEntry: false })
  if (!scopeStat?.isDirectory() || scopeStat.isSymbolicLink()) return undefined
  let scopeReal: string
  try {
    scopeReal = realpathSync(scope)
  } catch {
    return undefined
  }
  if (scopeReal !== scope) return undefined

  const intent = input.intent as Intent
  const graphOnly = graphNames.includes(intent as GraphIntent)
  const format = input.format ?? "default"
  const preset = input.preset ?? config.preset
  const defaults = resolvePreset(preset)
  const warmSessionGraph = Boolean(options?.session && hasWarmGraph(base, options.session))
  const defaultSteps = preset === undefined || preset === "auto" || warmSessionGraph ? 512 : defaults.steps
  const steps = limit(input.steps, 1, 512, defaultSteps)
  const minBytes = limit(input.minBytes, 128, 8192, 128)
  const defaultBudget = preset === undefined ? (options?.defaultBytes ?? defaults.bytes) : defaults.bytes
  const bytes = limit(input.bytes, 128, 8192, Math.max(minBytes, defaultBudget))
  const maxRows =
    input.bytes !== undefined || input.steps !== undefined || bytes > defaults.bytes
      ? Math.max(defaults.rows, Math.min(128, Math.ceil(bytes / 48)))
      : defaults.rows
  const depth = limit(
    input.depth,
    1,
    8,
    intent === "callers" || intent === "callees" || intent === "references" ? 1 : 3,
  )
  const matchMode: MatchMode = input.match ?? explicitMatch ?? "auto"
  const strict = input.strict ?? false
  const words = input.query.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []
  const terms = words.filter(
    (term) =>
      words.length === 1 || !/^(how|what|where|does|the|is|a|an|in|to|find|work|and|for|of|are|which)$/.test(term),
  )
  const trimmedQuery = input.query.trim()
  const matchScore = (text: string) => {
    if (matchMode === "exact") return text === trimmedQuery ? 5 : 0
    if (!terms.length) return 0
    let total = 0
    for (const term of terms) {
      const s = scoreTerm(term, text, matchMode)
      if (strict && !s) return 0
      total += s
    }
    return total
  }
  const matches = (text: string) => matchScore(text) > 0

  const maxCacheEntries = config.cache?.maxEntries ?? 256
  const { sessionStampStore } = cachesFor(base, options?.session)
  const statWarm = statWarmFor(base, options?.session)
  const warm = graphSnapshot(base, options?.session)
  const negSnapshots = new Map<string, PathSnapshot>()
  const pathFilter = new native.NativePathFilter([], [], [], scopePath || null)

  const loadIgnoreFast = async (dir: string, prefix: string, fileName = ".gitignore"): Promise<boolean> => {
    const file = join(dir, fileName)
    await authorize("glob", file)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    negSnapshots.set(
      file,
      !stat || stat.isSymbolicLink()
        ? { mtimeMs: -1, size: -1 }
        : { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs },
    )
    if (!stat?.isFile() || stat.isSymbolicLink()) return true
    await authorize("read", file)
    const cacheKey = `${file}\0${prefix}`
    const cached = ignoreRuleCache.get(cacheKey)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
      for (const rule of cached.rules) {
        pathFilter.addIgnoreRule({
          pattern: rule.pattern,
          dirOnly: rule.dirOnly,
          negate: rule.negate,
          prefix: rule.prefix,
        })
      }
      return true
    }
    if (realpathSync(file) !== file) return true
    const handle = await open(file, "r")
    const buffer = Buffer.alloc(65537)
    const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
    if (bytesRead > 65536 || buffer.subarray(0, bytesRead).includes(0)) return false
    const parsedRules: IgnoreRule[] = []
    for (const raw of buffer.toString("utf8", 0, bytesRead).split("\n")) {
      const rule = parseIgnoreLine(raw, prefix)
      if (rule) {
        parsedRules.push(rule)
        pathFilter.addIgnoreRule({
          pattern: rule.pattern,
          dirOnly: rule.dirOnly,
          negate: rule.negate,
          prefix: rule.prefix,
        })
      }
    }
    ignoreRuleCache.set(cacheKey, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      rules: parsedRules,
    })
    while (ignoreRuleCache.size > 256) ignoreRuleCache.delete(ignoreRuleCache.keys().next().value!)
    return true
  }

  for (let i = 0; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join("/")
    if (!(await loadIgnoreFast(join(base, prefix), prefix))) return undefined
    if (!(await loadIgnoreFast(join(base, prefix), prefix, ".cartoignore"))) return undefined
    if (!pathFilter.isEligible(parts.slice(0, i + 1).join("/"), true)) return undefined
  }

  const verifiedDirs = new Map<string, Map<string, "file" | "dir">>()
  const confirmed = new Set<string>()
  const dirQueue: string[] = [scopePath]
  const files: { rel: string; abs: string }[] = []
  let used = 0

  while (dirQueue.length) {
    const relDir = dirQueue.pop()!
    used++
    if (used > steps) return undefined
    const absDir = relDir ? join(base, relDir) : base
    await authorize("glob", absDir)
    const dStat = lstatSync(absDir, { throwIfNoEntry: false })
    if (!dStat?.isDirectory() || dStat.isSymbolicLink()) return undefined
    if (realpathSync(absDir) !== absDir) return undefined
    if (!(await loadIgnoreFast(absDir, relDir))) return undefined
    if (!(await loadIgnoreFast(absDir, relDir, ".cartoignore"))) return undefined
    const entries = readdirSync(absDir, { withFileTypes: true })
    const dirMap = new Map<string, "file" | "dir">()
    const subDirs: string[] = []
    const dirFiles: { rel: string; abs: string }[] = []
    const keptEligible: [string, boolean][] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return undefined
      const isDir = entry.isDirectory()
      const isFile = entry.isFile()
      if (!isDir && !isFile) continue
      dirMap.set(entry.name, isDir ? "dir" : "file")
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (!pathFilter.isEligible(childRel, isDir)) continue
      keptEligible.push([entry.name, isDir])
      if (isDir) {
        subDirs.push(childRel)
      } else {
        if (/\.(?:vue|svelte)$/i.test(childRel) || !isTypeScriptLike(childRel)) return undefined
        dirFiles.push({ rel: childRel, abs: join(absDir, entry.name) })
      }
    }
    verifiedDirs.set(absDir, dirMap)
    keptEligible.sort(([a], [b]) => compare(a, b))
    negSnapshots.set(absDir, {
      mtimeMs: dStat.mtimeMs,
      size: dStat.size,
      ctimeMs: dStat.ctimeMs,
      eligible: keptEligible.map(([n, d]) => (d ? `1:${n}` : `0:${n}`)).join("\0"),
      dirPath: relDir,
    })
    dirFiles.sort((a, b) => compare(a.rel, b.rel))
    for (const f of dirFiles) files.push(f)
    subDirs.sort((a, b) => compare(b, a))
    for (const d of subDirs) dirQueue.push(d)
    if (used + files.length > steps || files.length > 2048) return undefined
  }
  if (!files.length) return undefined
  used += files.length
  if (used > steps) return undefined

  const stats: Stats[] = Array.from({ length: files.length })
  if (options?.checkMany) {
    await options.checkMany(
      "read",
      files.map((f) => f.abs),
    )
    for (let i = 0; i < files.length; i++) {
      const st = lstatSync(files[i].abs, { throwIfNoEntry: false })
      if (!st?.isFile() || st.isSymbolicLink()) return undefined
      stats[i] = st
      negSnapshots.set(files[i].abs, { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs })
    }
  } else {
    for (let i = 0; i < files.length; i++) {
      const abs = files[i].abs
      await authorize("read", abs)
      const st = lstatSync(abs, { throwIfNoEntry: false })
      if (!st?.isFile() || st.isSymbolicLink()) return undefined
      stats[i] = st
      negSnapshots.set(abs, { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs })
    }
  }

  const keyPrefixBase = `${options?.session ?? ""}\0${base}\0`
  const readLimit = graphOnly || preset === "deep" || preset === "full" ? WIDE_BYTES : RELATION_BYTES
  const warmHits: (StatWarmEntry | undefined)[] = Array.from({ length: files.length })
  const warmKeys: string[] = []
  let allWarm = true
  for (let i = 0; i < files.length; i++) {
    const st = stats[i]
    const hit = statWarm.get(files[i].abs)
    if (
      hit &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size &&
      hit.ctimeMs === st.ctimeMs &&
      hit.readLimit >= readLimit
    ) {
      warmHits[i] = hit
      warmKeys.push(hit.key)
    } else {
      allWarm = false
    }
  }
  if (allWarm && !(typeof native.touchCachedBatch === "function" && native.touchCachedBatch(warmKeys))) allWarm = false

  const parsedGraphs: GraphFile[] = Array.from({ length: files.length })
  const mappedFiles = new Map<string, FileStamp>()

  if (allWarm) {
    for (let i = 0; i < files.length; i++) {
      const hit = warmHits[i]!
      const fg: GraphFile = { file: files[i].rel, symbols: [], calls: [], imports: [] }
      setRustKey(fg, hit.key)
      parsedGraphs[i] = fg
      confirmed.add(files[i].abs)
      const stamp: FileStamp = {
        relPath: files[i].rel,
        absPath: files[i].abs,
        mtimeMs: hit.mtimeMs,
        size: hit.size,
        hash: hit.hash,
        readLimit,
      }
      mappedFiles.set(files[i].rel, stamp)
      sessionStampStore.recordFile(base, stamp)
    }
  } else {
    const misses: {
      idx: number
      item: { path: string; file: string; keyPrefix: string; readLimit: number; expectedSize: number }
    }[] = []
    for (let i = 0; i < files.length; i++) {
      const hit = warmHits[i]
      if (hit && native.touchCachedFile(hit.key)) {
        const fg: GraphFile = { file: files[i].rel, symbols: [], calls: [], imports: [] }
        setRustKey(fg, hit.key)
        parsedGraphs[i] = fg
        confirmed.add(files[i].abs)
        const stamp: FileStamp = {
          relPath: files[i].rel,
          absPath: files[i].abs,
          mtimeMs: hit.mtimeMs,
          size: hit.size,
          hash: hit.hash,
          readLimit,
        }
        mappedFiles.set(files[i].rel, stamp)
        sessionStampStore.recordFile(base, stamp)
      } else {
        misses.push({
          idx: i,
          item: {
            path: files[i].abs,
            file: files[i].rel,
            keyPrefix: `${keyPrefixBase}${files[i].abs}\0`,
            readLimit,
            expectedSize: stats[i].size,
          },
        })
      }
    }
    if (misses.length) {
      const res = readAndParseSlimBatch(
        misses.map((m) => m.item),
        true,
        maxCacheEntries,
      )
      for (let j = 0; j < misses.length; j++) {
        const r = res[j]
        const i = misses[j].idx
        if (r.stale) return `STOP stale_cursor\nHINT ${nextStep("stale_cursor", intent)}`
        if (!r.ok || r.binary || r.truncated || r.incomplete) return undefined
        const st = stats[i]
        const fg: GraphFile = { file: files[i].rel, symbols: [], calls: [], imports: [] }
        linkCachedGraph(fg, r.graph)
        parsedGraphs[i] = fg
        warmHits[i] = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          ctimeMs: st.ctimeMs,
          key: r.key,
          hash: r.hash,
          readLimit,
          graph: r.graph,
        }
        statWarm.set(files[i].abs, warmHits[i]!)
        while (statWarm.size > 4096) statWarm.delete(statWarm.keys().next().value!)
        warm.set(r.key, r.graph)
        confirmed.add(files[i].abs)
        const stamp: FileStamp = {
          relPath: files[i].rel,
          absPath: files[i].abs,
          mtimeMs: st.mtimeMs,
          size: st.size,
          hash: r.hash,
          readLimit,
        }
        mappedFiles.set(files[i].rel, stamp)
        sessionStampStore.recordFile(base, stamp)
      }
      warm.publish(false)
    }
  }

  const resolveImport = workspaceResolver(base, authorize, signal, confirmed, verifiedDirs)
  const hits: Hit[] = []
  for (let i = 0; i < files.length; i++) {
    const rel = files[i].rel
    const imports = warmHits[i]!.graph.imports
    const fg = parsedGraphs[i]
    for (let j = 0; j < imports.length; j++) {
      const imp = imports[j]
      const resolved = await resolveImport(rel, imp.specifier)
      fg.imports.push({ ...imp, target: resolved })
      if (intent === "dependents") {
        const hitsTarget =
          (!input.targetFile || resolved === input.targetFile) &&
          (matches(imp.specifier) || (resolved && matches(resolved)) || imp.aliases?.some(matches))
        if (hitsTarget) {
          const target = resolved ?? imp.specifier
          const conf: "R" | "H" = !resolved ? "H" : "R"
          const q = resolved ? "" : "?"
          const relLabel = imp.reexport ? "re-exports" : "imports"
          hits.push({
            file: rel,
            text: `${conf} ${rel}:${imp.line} ${relLabel}${q} ${target}`,
            score: (resolved ? 40 : 20) + matchScore(target) * 8,
            conf,
            line: imp.line,
            symbol: target,
            kind: "import",
            target,
          })
        }
      }
    }
  }

  for (const [path, saved] of negSnapshots) {
    if (!options?.checkMany) await authorize("glob", path)
    const st = lstatSync(path, { throwIfNoEntry: false })
    const nowM = !st || st.isSymbolicLink() ? -1 : st.mtimeMs
    const nowS = !st || st.isSymbolicLink() ? -1 : st.size
    const nowC = !st || st.isSymbolicLink() ? undefined : st.ctimeMs
    if (nowM !== saved.mtimeMs || nowS !== saved.size || (saved.ctimeMs !== undefined && nowC !== saved.ctimeMs)) {
      if (saved.eligible !== undefined && saved.dirPath !== undefined && nowM !== -1) return undefined
      return `STOP stale_cursor\nHINT ${nextStep("stale_cursor", intent)}`
    }
  }
  if (options?.checkMany) await options.checkMany("glob", [...negSnapshots.keys()])

  if (matchMode === "exact") {
    const clarification = ambiguity(parsedGraphs, {
      query: input.query,
      intent,
      match: matchMode,
      targetFile: input.targetFile,
      exported: false,
      kind: undefined,
    })
    if (clarification) return undefined
  }

  if (input.targetFile && !parsedGraphs.some((g) => g.file === input.targetFile)) return undefined
  const isSimpleSymbol = /^[A-Za-z_$][\w$.@:-]*$/.test(trimmedQuery)
  const exactGraphQuery = matchMode === "exact" && graphOnly ? trimmedQuery : undefined
  let edges =
    exactGraphQuery || (matchMode === "auto" && isSimpleSymbol && graphOnly)
      ? analyze(
          parsedGraphs,
          intent as GraphIntent | "dependents",
          (s) => s === trimmedQuery || s.endsWith("." + trimmedQuery),
          depth,
          new Set(),
          false,
          input.targetFile,
          new Set(),
          false,
          {
            signal,
            exactQuery: trimmedQuery,
          },
        )
      : []
  if (!edges.length && !exactGraphQuery) {
    edges = analyze(
      parsedGraphs,
      intent as GraphIntent | "dependents",
      matches,
      depth,
      new Set(),
      false,
      input.targetFile,
      new Set(),
      false,
      {
        signal,
        termMatcher: { terms, mode: matchMode, strict },
      },
    )
  }
  if (intent === "dependents" && input.targetFile) {
    edges = edges.filter((e) => e.file !== input.targetFile)
  }
  for (const edge of edges) hits.push(edge)
  if (!hits.length) return undefined

  if (intent === "dependents" && hits.length > 1) {
    const grouped = new Map<string, { hit: Hit; lines: number[] }>()
    const passthrough: Hit[] = []
    for (const hit of hits) {
      if (hit.kind !== "import" || !hit.target || !hit.line) {
        passthrough.push(hit)
        continue
      }
      const key = `${hit.file}\0${hit.target}\0${hit.conf ?? ""}`
      const existing = grouped.get(key)
      if (!existing) grouped.set(key, { hit, lines: [hit.line] })
      else {
        if (!existing.lines.includes(hit.line)) existing.lines.push(hit.line)
        if (hit.line < (existing.hit.line ?? hit.line)) existing.hit = hit
      }
    }
    hits.length = 0
    hits.push(...passthrough)
    for (const { hit, lines } of grouped.values()) {
      if (lines.length > 1) {
        lines.sort((a, b) => a - b)
        hit.line = lines[0]
        hit.text = `${hit.text.replace(/:\d+/, `:${lines[0]}`)} (lines ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", ..." : ""})`
      }
      hits.push(hit)
    }
  }

  const seen = new Map<string, Hit>()
  for (const h of hits) {
    const id = `${h.file}\0${h.line ?? ""}\0${h.col ?? ""}\0${h.kind ?? ""}\0${h.symbol ?? ""}\0${h.target ?? ""}\0${h.hop ?? ""}\0${h.kind ? "" : h.text}`
    if (!seen.has(id)) seen.set(id, h)
  }
  const allRanked = [...seen.values()].sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.conf === "R") - Number(a.conf === "R") ||
      supportingFile(a.file) - supportingFile(b.file) ||
      compare(a.file, b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.col ?? 0) - (b.col ?? 0) ||
      compare(a.text, b.text),
  )
  const includeTests = input.includeTests ?? options?.defaultIncludeTests ?? true
  let ranked = allRanked
  if (
    !includeTests &&
    intent !== "tests" &&
    !(scopePath && TEST_FILE.test(scopePath)) &&
    !(input.targetFile && TEST_FILE.test(input.targetFile))
  ) {
    const prod = allRanked.filter((h) => !TEST_FILE.test(h.file))
    if (prod.length && prod.length < allRanked.length) return undefined
    ranked = allRanked
  }
  const sorted = graphOnly ? ranked : diversify(ranked, false, maxRows)
  if (sorted.length > maxRows) return undefined
  const rows = sorted.map((h) => formatHit(h, format))
  const stopLine = `STOP complete ${used}/${steps}`
  const stampId = sessionStampStore.saveSnapshot(base, mappedFiles, scopePath, true)
  const stampLine = `STAMP ${stampId}`
  const out = [...rows, stopLine, stampLine].join("\n")
  if (Buffer.byteLength(out, "utf8") <= bytes) return out
  const outNoStamp = [...rows, stopLine].join("\n")
  if (Buffer.byteLength(outNoStamp, "utf8") <= bytes) return outNoStamp
  return undefined
}

async function mapFull(
  base: string,
  input: Query,
  originalQuery: string,
  explicitMatch: MatchMode | undefined,
  originalIntent: Query["intent"],
  resumed: ReturnType<typeof peekCursor>,
  requestedFormat: Query["format"] | undefined,
  started: number,
  getPermissions: () => number,
  addPermissions: (n: number) => void,
  getDenied: () => unknown,
  authorize: Authorize,
  config: CartoConfig,
  signal: AbortSignal,
  options?: MapOptions,
) {
  const snapshotPath = async (path: string, checkEntries = false) => {
    await authorize("glob", path)
    return snapshot(path, checkEntries)
  }
  const { sessionFileCache, sessionStampStore, sessionNegativeLedger } = cachesFor(base, options?.session)
  const authorizeGroup = async (action: "read" | "glob", paths: string[]) => {
    if (!options?.checkMany) {
      for (const path of paths) await authorize(action, path)
      return
    }
    signal.throwIfAborted()
    addPermissions(paths.length)
    await options.checkMany(action, paths)
    signal.throwIfAborted()
  }
  const cacheEnabled = config.cache?.enabled !== false
  const deepCheck = input.checkStale || resumed?.meta?.checkStale || false
  const useFileCache = cacheEnabled && !deepCheck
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

  const meta = resumed?.meta
  const format = input.format ?? meta?.format ?? "default"
  const earlyPreset = input.preset ?? meta?.preset ?? config.preset
  const minBytes = limit(input.minBytes ?? meta?.minBytes, 128, 8192, 128)
  const earlyIntent = input.intent ?? meta?.intent ?? "understand"
  const isSummaryIntent =
    earlyIntent === "health" ||
    earlyIntent === "impact" ||
    earlyIntent === "modules" ||
    earlyIntent === "boundaries" ||
    earlyIntent === "diagram" ||
    earlyIntent === "unused-exports" ||
    earlyIntent === "unused" ||
    earlyIntent === "architecture" ||
    earlyIntent === "routes"
  const defaultBudget =
    earlyPreset === undefined
      ? format === "json" && options?.defaultJsonBytes
        ? isSummaryIntent
          ? Math.max(options.defaultJsonBytes, 6144)
          : options.defaultJsonBytes
        : options?.defaultBytes
          ? isSummaryIntent && options.defaultBytes >= 2048
            ? Math.max(options.defaultBytes, 4096)
            : options.defaultBytes
          : resolvePreset(earlyPreset).bytes
      : resolvePreset(earlyPreset).bytes
  const earlyBytes = limit(input.bytes ?? meta?.bytes, 128, 8192, Math.max(minBytes, defaultBudget))
  const stopEarly = (stop: string, hint = nextStep(stop, input.intent ?? meta?.intent)) => {
    if (format === "json") {
      const full = JSON.stringify({ stop, hits: [], hint })
      if (Buffer.byteLength(full, "utf8") <= earlyBytes) return full
      return JSON.stringify({ stop, hits: [] })
    }
    const baseLine = `STOP ${stop}`
    if (!hint) return baseLine
    const withHint = `${baseLine}\nHINT ${hint}`
    if (Buffer.byteLength(withHint, "utf8") <= earlyBytes) return withHint
    const avail = earlyBytes - Buffer.byteLength(baseLine, "utf8") - 9
    return avail >= 16 ? `${baseLine}\nHINT ${sliceUtf8(hint, avail)}...` : baseLine
  }
  if (resumed && peekCursor(input.cursor) !== resumed) return stopEarly("invalid_cursor")
  if (
    input.cursor &&
    (!meta ||
      meta.base !== base ||
      (meta.originalQuestion ?? meta.query) !== originalQuery ||
      meta.query !== input.query ||
      meta.session !== options?.session ||
      meta.config !== JSON.stringify(config))
  )
    return stopEarly("invalid_cursor")
  if (meta)
    for (const key of [
      "from",
      "to",
      "toFile",
      "includeTests",
      "expression",
      "strict",
      "changedOnly",
      "baseRef",
      "lsp",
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
    const retained = new Set(resumed.deferred.map((h) => join(base, h.file)))
    const graphPage =
      graphIntents.has(meta?.intent as Intent) ||
      meta?.intent === "impact" ||
      meta?.intent === "dependents" ||
      relationshipIntent(meta?.intent)
    let verifyDir: ((absDir: string, relDir: string) => Promise<string | undefined>) | undefined
    const getVerifyDir = () => {
      if (verifyDir) return verifyDir
      const rawIntent = input.intent ?? (meta?.intent as Intent | undefined) ?? "understand"
      const dirIntent: Intent = rawIntent !== "exact" && validIntents.has(rawIntent) ? rawIntent : "understand"
      const rawDirExt = input.ext ?? meta?.ext
      const dirExts = new Set(
        (rawDirExt?.length ? rawDirExt : (config.languages ?? []))
          .map((e) => e.trim().replace(/^\./, "").toLowerCase())
          .filter((e) => /^[a-z0-9]{1,12}$/.test(e)),
      )
      const dirIncludes = (input.include ?? meta?.include ?? []).slice(0, 12)
      const dirExcludes = [...(config.exclude ?? []), ...(input.exclude ?? meta?.exclude ?? [])].slice(0, 24)
      const dirScope = (validateScope(input.scope ?? meta?.scope) ?? []).join("/")
      const dirFilter = new native.NativePathFilter(dirIncludes, dirExcludes, [...dirExts], dirScope || null)
      for (const rule of resumed.ignoreRules ?? []) {
        dirFilter.addIgnoreRule({
          pattern: rule.pattern,
          dirOnly: rule.dirOnly,
          negate: rule.negate,
          prefix: rule.prefix,
        })
      }
      const dirSubtree = (pattern: string) => /^\/?([\w.@$-]+(?:\/[\w.@$-]+)*)\/\*\*$/.exec(pattern)?.[1]
      const dirRoots = dirIncludes.map(dirSubtree)
      const dirExcludedTrees = new Set(dirExcludes.map(dirSubtree))
      const dirEligible = (p: string, d: boolean) => {
        if (d && dirExcludedTrees.has(p)) return false
        if (
          d &&
          dirRoots.length &&
          !dirRoots.some((r) => !r || r === p || r.startsWith(p + "/") || p.startsWith(r + "/"))
        )
          return false
        return dirFilter.isEligible(p, d)
      }
      const dirKinds = new Set((input.kind ?? meta?.kind ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean))
      const dirExported = Boolean(input.exported ?? meta?.exported) || dirIntent === "exports"
      const dirDiscovery =
        dirIntent === "understand" ||
        dirIntent === "extend" ||
        dirIntent === "debug" ||
        dirIntent === "test" ||
        dirIntent === "concept"
      const dirZoom = input.zoom ?? meta?.zoom ?? 1
      const dirOpts = {
        intent: dirIntent,
        eligible: dirEligible,
        layout: dirZoom === 0 && (dirDiscovery || dirIntent === "architecture"),
        semantic: semanticIntents.includes(dirIntent as (typeof semanticIntents)[number]),
        context: dirIntent === "context",
        relationships: relationshipIntent(dirIntent) && !dirKinds.size && !dirExported,
      }
      verifyDir = (absDir, relDir) => dirEligibleSignature(absDir, relDir, dirOpts)
      return verifyDir
    }
    const snapshotBatch: [string, PathSnapshot][] = []
    const verifySnapshotBatch = async () => {
      if (options?.checkMany)
        await authorizeGroup(
          "glob",
          snapshotBatch.map(([path]) => path),
        )
      const current = await Promise.all(
        snapshotBatch.map(([path, saved]) => snapshot(path, saved.entries !== undefined)),
      )
      signal.throwIfAborted()
      for (let i = 0; i < snapshotBatch.length; i++) {
        const [path, saved] = snapshotBatch[i]
        const now = current[i]
        const unchanged =
          now.entries === saved.entries &&
          now.mtimeMs === saved.mtimeMs &&
          now.size === saved.size &&
          (saved.ctimeMs === undefined || now.ctimeMs === saved.ctimeMs)
        if (unchanged) continue
        if (
          !deepCheck &&
          saved.entries === undefined &&
          saved.eligible !== undefined &&
          saved.dirPath !== undefined &&
          now.mtimeMs !== -1
        ) {
          const sig = await getVerifyDir()(path, saved.dirPath)
          signal.throwIfAborted()
          if (sig === saved.eligible) {
            saved.mtimeMs = now.mtimeMs
            saved.size = now.size
            saved.ctimeMs = now.ctimeMs
            continue
          }
        }
        return false
      }
      return true
    }
    for (const [path, saved] of resumed.snapshots ?? []) {
      // Completed discovery rows are immutable. Recheck retained results and
      // directory membership; a graph must revalidate every contributing file.
      if (
        !graphPage &&
        !resumed.graph?.length &&
        !deepCheck &&
        !retained.has(path) &&
        resumed.stamps?.get(normalizePosix(relative(base, path)))?.absPath === path
      )
        continue
      if (!options?.checkMany) await authorize("glob", path)
      snapshotBatch.push([path, saved])
      if (snapshotBatch.length === 16 || saved.entries !== undefined) {
        if (!(await verifySnapshotBatch())) return stopEarly("stale_cursor")
        snapshotBatch.length = 0
      }
    }
    if (snapshotBatch.length && !(await verifySnapshotBatch())) return stopEarly("stale_cursor")
    const reads = new Set(resumed.graph?.map((f) => f.file))
    for (const file of resumed.windows?.keys() ?? []) reads.add(file)
    if (graphPage) for (const path of resumed.stamps?.keys() ?? []) reads.add(path)
    for (const hit of resumed.deferred) {
      if (hit.dir || hit.kind === "config" || hit.kind === "manifest" || hit.kind === "workspace")
        await authorize("glob", join(base, hit.file))
      else if (hit.symbol !== "stack") reads.add(hit.file)
      if ((hit.kind === "http" || hit.kind === "prisma") && hit.target) reads.add(hit.target)
    }
    const readPaths = Array.from(reads, (file) => join(base, file))
    for (let i = 0; i < readPaths.length; i += 16) await authorizeGroup("read", readPaths.slice(i, i + 16))
    if (deepCheck)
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
  if (!resumed && needsSymbol(input)) return stopEarly("no_matches", "Name the symbol, e.g. Who calls save?")

  signal.throwIfAborted()
  if (input.cursor) {
    if (peekCursor(input.cursor) !== resumed) return stopEarly("invalid_cursor")
    takeCursor(input.cursor)
  }

  const effectiveScopeInput = input.scope ?? meta?.scope
  const parts = validateScope(effectiveScopeInput)
  if (!parts) return stopEarly("invalid_scope")

  const rawPreset = input.preset ?? meta?.preset ?? config.preset
  const isAdaptive = Boolean(input.adaptive ?? meta?.adaptive) || rawPreset === "auto"
  const presetObj = resolvePreset(rawPreset)
  const effectiveIntentRaw = input.intent ?? (meta?.intent as Intent | undefined) ?? "understand"
  const intent: Intent =
    effectiveIntentRaw !== "exact" && validIntents.has(effectiveIntentRaw) ? effectiveIntentRaw : "understand"
  const graphOnly = graphIntents.has(intent)
  const context = intent === "context"
  const graphBudget = graphOnly || intent === "impact" || intent === "dependents"
  const warmSessionGraph = Boolean(options?.session && cacheEnabled && hasWarmGraph(base, options.session))
  const graphAuto =
    graphBudget &&
    (rawPreset === undefined || rawPreset === "auto" || warmSessionGraph) &&
    input.steps === undefined &&
    meta?.steps === undefined &&
    !meta?.shard &&
    (input.shards ?? 1) === 1
  const automatic =
    (rawPreset === undefined || rawPreset === "auto") &&
    input.steps === undefined &&
    meta?.steps === undefined &&
    !meta?.shard &&
    (input.shards ?? 1) === 1
  const defaultSteps = graphAuto ? 512 : presetObj.steps
  const maxStepsAllowed = graphBudget ? 512 : 64
  const ceilingSteps = limit(input.steps ?? meta?.steps, 1, maxStepsAllowed, defaultSteps)
  const ceilingBytes = earlyBytes
  const ceilingRows =
    input.bytes !== undefined || input.steps !== undefined || earlyBytes > presetObj.bytes
      ? Math.max(presetObj.rows, Math.min(128, Math.ceil(ceilingBytes / 48)))
      : presetObj.rows

  const overview =
    rawPreset === "quick" &&
    input.query.trim() === "*" &&
    intent === "understand" &&
    !input.kind?.length &&
    !input.exported &&
    !input.signatures &&
    !input.sample &&
    input.offset === undefined
  const zoom: 0 | 1 | 2 = input.zoom ?? meta?.zoom ?? (overview ? 0 : 1)
  const matchMode: MatchMode = input.match ?? (meta?.match as MatchMode | undefined) ?? "auto"
  const showSignatures = input.signatures ?? meta?.signatures ?? false
  const store =
    graphOnly && !semanticIntents.some((name) => name === intent) && cacheEnabled && options?.indexStorage
      ? factStore(options.indexStorage, base, signal, maxAgeMs, maxCacheEntries)
      : undefined
  const depth = limit(
    input.depth ?? meta?.depth,
    1,
    8,
    intent === "callers" || intent === "callees" || intent === "references"
      ? 1
      : intent === "path" || intent === "module-path"
        ? 8
        : 3,
  )
  const defaultPeek =
    format === "default" && rawPreset === undefined && input.bytes === undefined && meta?.bytes === undefined
      ? (options?.defaultPeek ?? 0)
      : 0
  const peekLines = format === "pointer" ? 0 : limit(input.peek ?? meta?.peek, 0, 5, defaultPeek)
  const explain = input.explain ?? meta?.explain ?? false
  const showStats = explain || (input.stats ?? meta?.stats ?? false)
  const strict = input.strict ?? meta?.strict ?? false
  const semantic = semanticIntents.find((name) => name === intent)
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
    for (const term of terms) {
      const score = scoreTerm(term, text, matchMode)
      if (strict && !score) return 0
      total += score
    }
    return total
  }
  const matches = (text: string) => matchScore(text) > 0
  // Only these discovery intents intentionally mix paths, declarations and call hints.
  const discovery =
    intent === "understand" || intent === "extend" || intent === "debug" || intent === "test" || intent === "concept"
  const layout = zoom === 0 && (discovery || intent === "architecture")
  const all = wildcard || !input.query.trim()
  const metadataMatch = (path: string, role: string) =>
    all || matches(path) || matches(path.split("/").at(-1)!) || matches(role)
  const reverse = intent === "impact" || (intent === "dependents" && zoom === 2 && !kinds.size && !exportedOnly)
  const useGraph = graphOnly || reverse
  const relationships = relationshipIntent(intent) && !kinds.size && !exportedOnly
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

  const focus =
    (
      {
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
      } as Partial<Record<Intent, RegExp>>
    )[intent] ?? entry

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
    (intent === "concept" && /^(src|lib|app|cmd)\//.test(path) ? 10 : 0) +
    (/^(src|lib|packages|app|cmd)$/.test(path) || preferredDirs.has(path) ? 10 : 0) -
    path.split("/").length
  const scopePath = parts.join("/")
  // Queue preference is deliberately separate from result relevance. A file
  // name can predict a useful starting point, never rule out another file.
  const prioritize = traversalPriority(
    input.query,
    [input.from ?? meta?.from, input.targetFile ?? meta?.targetFile, input.toFile ?? meta?.toFile],
    intent,
  )
  const offset = input.offset ?? meta?.offset ?? 0
  const reqOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
  const sample = input.sample ?? meta?.sample
  const sampled = sample !== undefined || input.offset !== undefined || meta?.offset !== undefined
  const sampleMode = sample === "tail" ? "tail" : "head"
  let wide = meta?.wide ?? (graphOnly || rawPreset === "deep" || rawPreset === "full")
  const targeted = discovery && !layout && !all && terms.length > 0

  // A near match is safe to offer only after a complete scan. Do not
  // retain source-derived names outside their authorized discovery page.
  const suggestDiscovery =
    !resumed &&
    intent === "understand" &&
    targeted &&
    !strict &&
    !explicitMatch &&
    !sampled &&
    !input.targetFile &&
    /^[\p{L}_$][\p{L}\p{N}_$]{3,199}$/u.test(input.query.trim())
  const bareDiscovery =
    intent === "understand" &&
    zoom === 1 &&
    !rawPreset &&
    input.bytes === undefined &&
    meta?.bytes === undefined &&
    !sampled &&
    !explicitMatch &&
    !strict
  const routedIntent =
    meta?.routedIntent ??
    (originalIntent !== intent && (originalQuery !== input.query || originalIntent !== undefined) ? intent : undefined)
  const cursorMeta: CursorMeta = {
    originalQuestion: originalQuery !== input.query ? originalQuery : undefined,
    routedIntent,
    suggestDefinitions:
      !explicitMatch && (meta?.suggestDefinitions ?? (originalQuery !== input.query && intent === "definitions")),
    checkStale: deepCheck,
    shard: meta?.shard || requestedShards > 1,
    from: input.from ?? meta?.from,
    to: input.to ?? meta?.to,
    toFile: input.toFile ?? meta?.toFile,
    includeTests: input.includeTests ?? meta?.includeTests,
    expression: input.expression ?? meta?.expression,
    strict,
    explain,
    changedOnly: input.changedOnly ?? meta?.changedOnly,
    baseRef: input.baseRef ?? meta?.baseRef,
    lsp: input.lsp ?? meta?.lsp,
    session: options?.session,
    config: JSON.stringify(config),
    targetFile: input.targetFile ?? meta?.targetFile,
    preset: rawPreset,
    adaptive: isAdaptive,
    steps: input.steps ?? meta?.steps,
    bytes: input.bytes ?? meta?.bytes,
    minBytes: input.minBytes ?? meta?.minBytes,
    base,
    query: input.query,
    depth,
    wide,
    sample,
    offset: input.offset ?? meta?.offset,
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
    peek: input.peek === undefined ? meta?.peek : peekLines,
    compact: input.compact ?? meta?.compact,
    stats: showStats || undefined,
    cochange: cochangeOpt,
  }
  if (cursorMeta.targetFile && !validateScope(cursorMeta.targetFile)) return stopEarly("invalid_scope")
  if (cursorMeta.toFile && !validateScope(cursorMeta.toFile)) return stopEarly("invalid_scope")
  if (intent === "module-path" && cursorMeta.from && !validateScope(cursorMeta.from)) return stopEarly("invalid_scope")
  if ((intent === "path" && !cursorMeta.to) || (intent === "module-path" && !(cursorMeta.toFile ?? cursorMeta.to)))
    return stopEarly("missing_destination")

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

  if (
    !meta?.wide &&
    !singleFile &&
    automatic &&
    (intent === "impact" || intent === "dependents" || intent === "error")
  ) {
    wide = true
    cursorMeta.wide = true
  }
  const readLimit = sampled
    ? SAMPLE_BYTES
    : wide
      ? WIDE_BYTES
      : zoom === 2 || isRelIntent || targeted
        ? RELATION_BYTES
        : SAMPLE_BYTES

  const isNarrow = !isBroadIntent && terms.length <= 1 && (matchMode === "exact" || singleFile)
  let steps = ceilingSteps
  let bytes = ceilingBytes
  let maxRows = ceilingRows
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
  const prior = input.since ? sessionStampStore.getSnapshot(input.since, base) : undefined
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
      if (getDenied()) throw getDenied()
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
    const snap = prior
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
    suggestDiscovery,
    strict,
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

  const allowNegative =
    cacheEnabled &&
    !relationships &&
    !isRelIntent &&
    !reqOffset &&
    !sample &&
    intent !== "changes" &&
    intent !== "history" &&
    intent !== "config" &&
    zoom !== 2
  if (
    allowNegative &&
    !resumed &&
    requestedShards === 1 &&
    !input.checkStale &&
    !input.since &&
    stalePaths.size === 0
  ) {
    if (!explain && (await sessionNegativeLedger.checkNoMatch(negKey, signal, authorize))) {
      if (singleFile) await authorize("read", scope)
      const cachedLines = [`STOP no_matches 0/${steps} steps results=0 cached`]
      emitFooterFit(cachedLines, `HINT ${nextStep("no_matches", intent)}`, bytes)
      if (showStats) emitFooterFit(cachedLines, "STATS dirs=0 files=0 hits=0", bytes)
      return format === "json" ? stopEarly("no_matches") : cachedLines.join("\n")
    }
  }

  const hits: Hit[] = []
  const rankConcept = intent === "concept" && !strict && matchMode !== "exact" && !all
  const conceptDocs: ConceptDoc[] = []
  const conceptCandidates = new Map<number, { hit: Hit; included: boolean }>()
  let correction: { symbol: string; file: string; line: number } | undefined
  const ignoreRules: IgnoreRule[] = resumed?.ignoreRules ? [...resumed.ignoreRules] : []
  const pathFilter = new native.NativePathFilter(includeList, excludeList, [...exts], scopePath || null)
  for (const rule of ignoreRules) {
    pathFilter.addIgnoreRule({
      pattern: rule.pattern,
      dirOnly: rule.dirOnly,
      negate: rule.negate,
      prefix: rule.prefix,
    })
  }
  const mappedFiles = new Map<string, FileStamp>(resumed?.stamps)
  const fileLines = new Map<string, string[]>()
  const lineOffsets = resumed?.lineOffsets ?? new Map<string, number>()
  const retry = new Set(resumed?.retry)
  const graph = resumed?.graph ?? []
  const windows = resumed?.windows ?? new Map<string, string>()
  let windowBytes = Array.from(windows.values()).reduce((n, s) => n + Buffer.byteLength(s), 0)
  const diagnostics: Record<string, number> = { ...resumed?.diagnostics }
  const note = (reason: string) => {
    diagnostics[reason] = (diagnostics[reason] ?? 0) + 1
  }
  let unresolved = resumed?.unresolved ?? 0
  let reused = 0
  const negSnapshots = new Map<string, PathSnapshot>(resumed?.snapshots)
  const visitedDirsForSnap = new Set<string>()
  let used = 0
  let partial = resumed?.partial ?? false
  let widened = false
  let gitAuthorized = false
  const authorizeGit = async () => {
    if (gitAuthorized) return
    await authorize("glob", join(base, ".git"))
    gitAuthorized = true
  }

  const loadIgnore = async (dir: string, prefix: string, fileName = ".gitignore") => {
    const file = join(dir, fileName)
    // Use the same authorized observation for the snapshot and the read decision.
    await authorize("glob", file)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    negSnapshots.set(
      file,
      !stat || stat.isSymbolicLink()
        ? { mtimeMs: -1, size: -1 }
        : { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs },
    )
    if (!stat?.isFile() || stat.isSymbolicLink()) return
    await authorize("read", file)
    try {
      const cacheKey = `${file}\0${prefix}`
      const cached = ignoreRuleCache.get(cacheKey)
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
        for (const rule of cached.rules) {
          ignoreRules.push(rule)
          pathFilter.addIgnoreRule({
            pattern: rule.pattern,
            dirOnly: rule.dirOnly,
            negate: rule.negate,
            prefix: rule.prefix,
          })
        }
        return
      }
      if ((await realpath(file)) !== file) return
      const handle = await open(file, "r")
      const buffer = Buffer.alloc(65537)
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      if (bytesRead > 65536 || buffer.subarray(0, bytesRead).includes(0)) {
        note("ignore_incomplete")
        partial = true
        return
      }
      const parsedRules: IgnoreRule[] = []
      for (const raw of buffer.toString("utf8", 0, bytesRead).split("\n")) {
        const rule = parseIgnoreLine(raw, prefix)
        if (rule) {
          parsedRules.push(rule)
          ignoreRules.push(rule)
          pathFilter.addIgnoreRule({
            pattern: rule.pattern,
            dirOnly: rule.dirOnly,
            negate: rule.negate,
            prefix: rule.prefix,
          })
        }
      }
      ignoreRuleCache.set(cacheKey, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ctimeMs: stat.ctimeMs,
        rules: parsedRules,
      })
      while (ignoreRuleCache.size > 256) ignoreRuleCache.delete(ignoreRuleCache.keys().next().value!)
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }

  // Only prune literal rooted subtrees. A basename glob can match at any depth.
  const subtree = (pattern: string) => /^\/?([\w.@$-]+(?:\/[\w.@$-]+)*)\/\*\*$/.exec(pattern)?.[1]
  const roots = includeList.map(subtree)
  const excludedTrees = new Set(excludeList.map(subtree))
  const eligible = (path: string, dir: boolean) => {
    if (dir && excludedTrees.has(path)) return false
    if (
      dir &&
      roots.length &&
      !roots.some((root) => !root || root === path || root.startsWith(path + "/") || path.startsWith(root + "/"))
    )
      return false
    return pathFilter.isEligible(path, dir)
  }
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
      strict,
      input.query,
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

  // During a graph traversal we validate the directory and every visited
  // file again before analysis. Reuse confirmed paths for relative imports
  // rather than repeating two filesystem probes per already mapped source.
  const confirmed = new Set<string>()
  const verifiedDirs = new Map<string, Map<string, "file" | "dir">>()
  const resolveImport = workspaceResolver(
    base,
    async (action, path) => {
      await authorize(action, path)
      if (action === "read" && !negSnapshots.has(path)) negSnapshots.set(path, await snapshot(path))
    },
    signal,
    useGraph || intent === "dependents" ? confirmed : undefined,
    verifiedDirs,
  )
  const targetFile = cursorMeta.targetFile ?? (singleFile ? scopePath : undefined)
  if (intent === "history" && !singleFile) return stopEarly("file_required")
  if (intent === "history" && !resumed) {
    await authorize("read", scope)
    await authorizeGit()
    try {
      const history = await symbolHistory(base, scopePath, input.query, signal)
      for (const [i, entry] of history.entries())
        hits.push({
          file: scopePath,
          line: 1,
          kind: "history",
          symbol: entry.split(" ")[0],
          conf: "D",
          score: 100 - i,
          text: `D ${scopePath}:1 ${entry} occurrence count changed`,
        })
      if (history.length === 32) {
        partial = true
        note("history_limit")
      }
    } catch {
      signal.throwIfAborted()
      partial = true
      note("git_unavailable")
    }
  }
  if (intent === "related" && singleFile && !resumed && (all || matches(scopePath))) {
    hits.push({
      file: scopePath,
      line: 1,
      conf: "D",
      kind: "subject",
      symbol: "subject",
      score: 0,
      text: `D ${scopePath}:1 related subject`,
    })
  }
  const shouldCochange =
    (discovery || intent === "related" || intent === "impact") &&
    (cochangeOpt === true || (cochangeOpt !== false && (intent === "related" || intent === "impact")))
  const cochangeTargets = targetFile ? [targetFile] : scopePath ? [scopePath] : terms
  let coChanged = new Map<string, number>()
  if (!signal.aborted && steps > 1 && requestedShards === 1 && shouldCochange) {
    await authorizeGit()
    coChanged = await getCoChangedFiles(base, cochangeTargets, signal, 50, !targetFile && !scopePath)
  }

  let changedFiles = new Set<string>()
  let diff: Comparison | undefined
  const review = intent === "changed-impact" && (cursorMeta.changedOnly || cursorMeta.baseRef !== undefined)
  if (cursorMeta.baseRef !== undefined && intent !== "changes" && intent !== "changed-impact")
    return stopEarly("invalid_base", "Use baseRef with changes or changed-impact")
  if (review || cursorMeta.baseRef !== undefined) {
    if (sampled && review) return stopEarly("invalid_sample", "Remove sample and offset for diff review")
    await authorizeGit()
    try {
      diff = await comparison(base, cursorMeta.baseRef ?? "HEAD", signal)
      if (!diff) return stopEarly("invalid_base", "Use a local branch, tag, commit or HEAD~N")
      changedFiles = new Set(diff.files.keys())
    } catch {
      signal.throwIfAborted()
      if (cursorMeta.baseRef !== undefined)
        return stopEarly("invalid_base", "Check the Git repository and local revision")
      partial = true
      note("diff_unavailable")
    }
  }
  if (!diff && (intent === "changes" || intent === "impact" || intent === "debug" || intent === "changed-impact")) {
    await authorizeGit()
    changedFiles = await getChangedFiles(base, signal, () => {
      note("git_unavailable")
      if (intent === "changes" || intent === "changed-impact") partial = true
    })
  }
  const gitState =
    intent === "changes" || intent === "changed-impact"
      ? hashContent(JSON.stringify(diff ? [diff.commit, ...diff.files] : [...changedFiles].sort()))
      : undefined
  if (resumed?.gitState && resumed.gitState !== gitState) return stopEarly("stale_cursor")
  const visibleChanges = new Set<string>()
  if ((intent === "changes" && !resumed) || (review && diff && (!resumed || resumed.queue.length))) {
    const loaded = new Set<string>()
    for (const path of diff?.paths ?? changedFiles) {
      // Live files already go through scoped, authorized graph traversal.
      // Only historical paths need a separate visibility check for review.
      if (review && diff?.files.has(path) && diff.files.get(path)?.status !== "deleted") continue
      const components = validateScope(path)
      if (
        !components ||
        (scopePath && path !== scopePath && !path.startsWith(scopePath + "/")) ||
        (intent === "changes" && !wildcard && !matches(path))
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
          const dirStat = await lstat(dir).catch(() => undefined)
          if (dirStat) {
            if (dirStat.isSymbolicLink() || (await realpath(dir).catch(() => "")) !== dir) {
              skip = true
              break
            }
            await loadIgnore(dir, prefix)
            await loadIgnore(dir, prefix, ".cartoignore")
          }
          loaded.add(prefix)
        }
      }
      if (skip || !eligible(path, false)) continue
      const fullChanged = join(base, path)
      await authorize("glob", fullChanged)
      const changedStat = await lstat(fullChanged).catch(() => undefined)
      if (
        changedStat &&
        (changedStat.isSymbolicLink() || (await realpath(fullChanged).catch(() => "")) !== fullChanged)
      ) {
        note("symlink")
        continue
      }
      visibleChanges.add(path)
    }
    for (const path of visibleChanges) {
      if (!changedFiles.has(path) || (cursorMeta.targetFile && cursorMeta.targetFile !== path)) continue
      const change = diff?.files.get(path)
      if (intent === "changed-impact" && change?.status !== "deleted") continue
      if (!wildcard && !matches(path)) continue
      const label = change?.status ?? "changed"
      const from = change?.previous && visibleChanges.has(change.previous) ? ` from ${change.previous}` : ""
      hits.push({
        file: path,
        text: `D ${path}:1 ${label}${from}`,
        score: 45,
        conf: "D",
        line: 1,
        symbol: label,
        kind: change?.status,
      })
    }
  }
  const stackFrames = intent === "error" || intent === "debug" ? parseStackTrace(input.query) : []
  if (stackFrames.length) {
    const loadedFrameDirs = new Set<string>()
    for (const frame of stackFrames) {
      const frameParts = validateScope(frame.file)
      if (!frameParts || (scopePath && frame.file !== scopePath && !frame.file.startsWith(scopePath + "/"))) continue
      let frameIgnored = false
      for (let i = 0; i < frameParts.length; i++) {
        const prefix = frameParts.slice(0, i).join("/")
        if (prefix && !eligible(prefix, true)) {
          frameIgnored = true
          break
        }
        if (!loadedFrameDirs.has(prefix)) {
          const dir = join(base, prefix)
          await authorize("glob", dir)
          const dirStat = await lstat(dir).catch(() => undefined)
          if (dirStat) {
            if (dirStat.isSymbolicLink() || (await realpath(dir).catch(() => "")) !== dir) {
              frameIgnored = true
              break
            }
            await loadIgnore(dir, prefix)
            await loadIgnore(dir, prefix, ".cartoignore")
          }
          loadedFrameDirs.add(prefix)
        }
      }
      if (frameIgnored || !eligible(frame.file, false)) continue
      hits.push({
        file: frame.file,
        text: `H ${frame.file}:${frame.line} stack frame`,
        score: 90,
        conf: "H",
        line: frame.line,
        symbol: "stack",
      })
    }
  }

  const visited = resumed?.visited ?? new Set<string>()
  const emitted = resumed?.emitted ?? new Set<string>()
  let dirCount = resumed?.dirs ?? 0
  let fileCount = resumed?.files ?? 0
  const metadata = (path: string) => {
    const name = path.split("/").at(-1)!
    const role =
      intent === "config" &&
      (CONFIG_FILE.test(name) ||
        /^\.env(?:\.[\w-]+)?$/i.test(name) ||
        /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path))
        ? "config"
        : intent === "architecture" && WORKSPACE_FILE.test(name)
          ? "workspace"
          : manifest.test(name) && (layout || intent === "architecture" || intent === "config")
            ? "manifest"
            : undefined
    if (!role) return false
    if (layout || metadataMatch(path, role))
      hits.push({
        file: path,
        text: `D ${path}:1 ${role}`,
        score: score(path) + (role === "workspace" ? 40 : role === "config" ? 32 : intent === "architecture" ? 28 : 2),
        conf: "D",
        line: 1,
        symbol: role,
        kind: role,
      })
    return true
  }
  const metadataOnly = singleFile && !resumed && (metadata(scopePath) || intent === "config")
  const queue: Candidate[] = resumed
    ? [...resumed.queue]
    : intent === "changes" || intent === "history" || metadataOnly
      ? []
      : [{ path: scopePath, directory: !singleFile, score: 0 }]
  const queueOrder = (a: Candidate, b: Candidate) =>
    (a.priority ?? 0) - (b.priority ?? 0) || a.score - b.score || compare(b.path, a.path)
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
      note("directory_changed")
      return { children: out, produced, dirPartial: true, full }
    }
    if (cacheEnabled && !resumed && recordHits && !item.offset && !explain && !deepCheck && !input.since && !useGraph) {
      const corridorKey = `${full}\0${filterSig()}`
      if (await sessionNegativeLedger.checkCorridor(corridorKey, signal, authorize)) {
        return { children: out, produced, dirPartial: false, full }
      }
    }
    if (!item.offset) dirCount++
    negSnapshots.set(full, await snapshot(full, deepCheck))
    if (!item.offset) {
      await loadIgnore(full, item.path)
      await loadIgnore(full, item.path, ".cartoignore")
    }
    let count = 0
    const children: { name: string; directory: boolean; file: boolean }[] = []
    const keptEligible: [string, boolean][] = []
    const dirListing = !item.offset ? new Map<string, "file" | "dir">() : undefined
    const offset = item.offset ?? 0
    const batch = 2048
    let dirSplit = false
    for await (const child of await opendir(full)) {
      signal.throwIfAborted()
      if (++count <= offset) continue
      if (count > offset + batch) {
        out.push({ ...item, offset: offset + batch, score: Number.MIN_SAFE_INTEGER, priority: 0 })
        produced++
        dirSplit = true
        note("directory_batches")
        break
      }
      if (dirListing && !child.isSymbolicLink()) {
        if (child.isFile()) dirListing.set(child.name, "file")
        else if (child.isDirectory()) dirListing.set(child.name, "dir")
      }
      if (child.name === ".gitignore" || child.name === ".cartoignore") continue
      if (
        (!safe(child.name) &&
          !(intent === "config" && (CONFIG_FILE.test(child.name) || /^\.env(?:\.[\w-]+)?$/i.test(child.name)))) ||
        child.isSymbolicLink()
      ) {
        note(child.isSymbolicLink() ? "symlink" : "excluded_name")
        continue
      }
      children.push({ name: child.name, directory: child.isDirectory(), file: child.isFile() })
    }
    if (dirListing && !dirSplit) verifiedDirs.set(full, dirListing)
    for (const child of children) {
      const path = normalizePosix(item.path ? `${item.path}/${child.name}` : child.name)
      const directory = child.directory
      if (!eligible(path, directory)) {
        note("filtered")
        continue
      }
      if (!directory && child.file && metadata(path)) {
        keptEligible.push([child.name, false])
        produced++
        continue
      }
      if (!directory && intent === "config") continue
      const schema = (context || relationships) && intent !== "routes" && path.endsWith(".prisma")
      if (!directory && (!child.file || (!source.test(path) && !schema) || /\.(min|generated)\./i.test(path))) {
        note("unsupported")
        continue
      }
      if (semantic && !directory && !isTypeScriptLike(path) && !/\.(?:vue|svelte)$/i.test(path)) {
        note("non_js_ts")
        continue
      }
      keptEligible.push([child.name, directory])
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
        if (intent === "related" && !directory && targetFile && isCompanionFile(targetFile, path)) {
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
          layout ||
          (intent === "architecture" &&
            !directory &&
            isEntryPath(path) &&
            !TEST_FILE.test(path) &&
            metadataMatch(path, "entry")) ||
          (!directory &&
            discovery &&
            !kinds.size &&
            !exportedOnly &&
            (matches(path) || (all && (intent === "understand" ? isEntryPath(path) : focus.test(path)))))
        ) {
          const entryCandidate = !directory && isEntryPath(path) && !TEST_FILE.test(path)
          const role = directory ? "/ directory" : entryCandidate ? ":1 entry candidate" : ":1 source"
          const conf = entryCandidate ? "H" : "D"
          hits.push({
            file: path,
            text: `${conf} ${path}${role}`,
            score: priority + (layout && directory && item.path === scopePath ? 16 : 0),
            conf,
            line: directory ? undefined : 1,
            dir: directory,
          })
          produced++
        }
      }
      if (directory || !layout) {
        out.push({ path, directory, score: priority, priority: prioritize(path, directory) })
        produced++
      }
    }
    if (!item.offset && !dirPartial && !dirSplit && !deepCheck) {
      const dirSnap = negSnapshots.get(full)
      if (dirSnap) {
        keptEligible.sort(([a], [b]) => compare(a, b))
        dirSnap.dirPath = item.path
        dirSnap.eligible = keptEligible.map(([n, d]) => (d ? `${n}/` : n)).join("\0")
      }
    }
    if (cacheEnabled && !resumed && recordHits && !dirPartial && produced === 0 && !useGraph) {
      const snap = new Map<string, PathSnapshot>()
      snap.set(full, await snapshotPath(full))
      snap.set(join(full, ".gitignore"), await snapshotPath(join(full, ".gitignore")))
      snap.set(join(full, ".cartoignore"), await snapshotPath(join(full, ".cartoignore")))
      sessionNegativeLedger.setCorridor(`${full}\0${filterSig()}`, snap)
    }
    // Broad runs of numbered siblings can otherwise consume a whole page
    // before any other module is visited. Keep one representative in the
    // first tier, without demoting explicit file or query-token matches.
    if (targeted && out.length > steps) {
      const representatives = new Map<string, Candidate>()
      for (const child of out) {
        if (child.directory || child.priority) continue
        const family = child.path.replace(/\d+(?=\.[^.]+$)/, "#")
        if (family === child.path) continue
        const prior = representatives.get(family)
        if (!prior) representatives.set(family, child)
        else if (queueOrder(child, prior) > 0) {
          prior.priority = -1
          representatives.set(family, child)
        } else child.priority = -1
      }
    }
    return { children: out, produced, dirPartial, full }
  }

  if (requestedShards > 1 && !resumed && intent !== "changes" && intent !== "history") {
    let shardCandidates: Candidate[] = []
    const expandedDirs = new Set<string>()
    if (singleFile && !metadataOnly) {
      shardCandidates = [{ path: scopePath, directory: false, score: 0 }]
    } else if (!singleFile) {
      const pending: Candidate[] = [{ path: scopePath, directory: true, score: 0 }]
      const maxExpand = Math.min(steps, requestedShards)
      while (pending.length && used < maxExpand && shardCandidates.length + pending.length < requestedShards) {
        signal.throwIfAborted()
        pending.sort((a, b) => queueOrder(b, a))
        const dirItem = pending.shift()!
        if (dirItem.offset) {
          shardCandidates.push(dirItem)
          continue
        }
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
          if (getDenied()) throw getDenied()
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
        diagnostics: { ...diagnostics },
        gitState,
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
    const loadedCoDirs = new Set<string>()
    const rankedCo = [...coChanged.entries()].sort((a, b) => b[1] - a[1] || compare(a[0], b[0])).slice(0, 6)
    for (const [coPath, coCount] of rankedCo) {
      if (used >= steps) break
      signal.throwIfAborted()
      const coParts = validateScope(coPath)
      if (!coParts || !coParts.length) continue
      let coSkip = false
      for (let i = 0; i < coParts.length; i++) {
        const prefix = coParts.slice(0, i).join("/")
        if (prefix && !eligible(prefix, true)) {
          coSkip = true
          break
        }
        if (!loadedCoDirs.has(prefix)) {
          const dir = join(base, prefix)
          await authorize("glob", dir)
          const dirStat = await lstat(dir).catch(() => undefined)
          if (!dirStat || dirStat.isSymbolicLink() || (await realpath(dir).catch(() => "")) !== dir) {
            coSkip = true
            break
          }
          await loadIgnore(dir, prefix)
          await loadIgnore(dir, prefix, ".cartoignore")
          loadedCoDirs.add(prefix)
        }
      }
      if (coSkip || !eligible(coPath, false)) continue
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
    !deepCheck

  // Overlap bounded reads for consecutive graph files. Permissions and result
  // consumption stay in traversal order. Never read beyond the page budget.
  const readHead = async (path: string, beforeStat?: Stats, dirVerified = false) => {
    let stat: Stats
    if (beforeStat && dirVerified) {
      if (!beforeStat.isFile() || beforeStat.isSymbolicLink()) return
      stat = beforeStat
    } else {
      const [canonical, st] = await Promise.all([realpath(path), beforeStat ?? lstat(path)])
      if (canonical !== path || !st.isFile() || st.isSymbolicLink()) return
      stat = st
    }
    signal.throwIfAborted()
    const cached =
      useFileCache && stat.size <= Math.min(readLimit, RELATION_BYTES)
        ? sessionFileCache.get(path, stat.mtimeMs, stat.size, stat.ctimeMs)
        : undefined
    if (cached && !cached.truncated) return { stat, cached }
    const handle = await open(path, "r")
    try {
      const info = await handle.stat()
      if (!info.isFile()) return
      signal.throwIfAborted()
      const buf = Buffer.alloc(Math.min(info.size, readLimit))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      const binary = buf.subarray(0, bytesRead).includes(0)
      const content = binary ? "" : buf.toString("utf8", 0, bytesRead)
      return {
        stat: info,
        cached: {
          content,
          binary,
          truncated: bytesRead < info.size,
          hash: binary ? "" : hashContent(content),
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
        },
        fresh: true,
      }
    } finally {
      await handle.close()
    }
  }
  const heads = new Map<string, ReturnType<typeof readHead>>()
  const slimParsed = new Map<string, { graph: GraphFile; incomplete: boolean; reused: boolean }>()
  const batchHeads =
    (useGraph || intent === "dependents") &&
    !canUsePersistedMeta &&
    reqOffset === 0 &&
    sampleMode !== "tail" &&
    readLimit <= WIDE_BYTES
  const useSlimGraph =
    batchHeads &&
    hasBatchNative() &&
    cacheEnabled &&
    !discovery &&
    !usePersistent &&
    !context &&
    !relationships &&
    !semantic &&
    !store &&
    intent !== "exports" &&
    intent !== "routes" &&
    intent !== "architecture" &&
    intent !== "error"
  // Continue in-place across empty batches. Re-entering map via a cursor
  // would reauthorize every earlier file and rebuild the module resolver.
  const expandGraph = graphAuto
  const warm =
    automatic &&
    (useGraph || intent === "dependents") &&
    cacheEnabled &&
    !sampled &&
    !store &&
    !usePersistent &&
    !deepCheck &&
    !input.since
      ? graphSnapshot(base, options?.session)
      : undefined
  // A prior page already validated its own file identities. Keep its syntax
  // records available to other intents even when the graph needs a cursor.
  const traversalStart = performance.now()
  const expandSearch =
    automatic &&
    (intent === "architecture" ||
      intent === "routes" ||
      intent === "error" ||
      intent === "config" ||
      intent === "exports" ||
      intent === "dependencies" ||
      intent === "related" ||
      intent === "debug" ||
      intent === "extend" ||
      intent === "test" ||
      (targeted && (intent === "concept" || includeList.length || excludeList.length || terms.length > 1)))
  while (queue.length) {
    if (
      (expandGraph || expandSearch) &&
      used >= 64 &&
      !heads.size &&
      performance.now() - traversalStart > (expandGraph ? 16000 : 2500)
    ) {
      break
    }
    if (used >= steps) {
      if (expandGraph && steps >= ceilingSteps && steps < 16384) {
        steps += 512
      } else if (
        expandSearch &&
        steps >= ceilingSteps &&
        steps < 512 &&
        ((intent === "architecture" && all) ||
          (intent === "routes" && !hits.some((h) => h.kind === "routes" && !h.symbol?.startsWith("react hook "))) ||
          (intent !== "routes" &&
            !hits.some(
              (h) =>
                h.kind === "decl" ||
                h.kind === "architecture" ||
                h.kind === "import" ||
                h.kind === "config" ||
                h.kind === "error",
            ) &&
            ![...conceptCandidates.values()].some((c) => c.included)))
      ) {
        steps = Math.min(512, steps + 64)
      } else if (isAdaptive && steps < ceilingSteps) {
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
    if (visited.has(item.path) && !item.offset) continue
    visited.add(item.path)
    used++
    const full = join(base, item.path)
    if (item.directory) {
      try {
        const res = await expandDir(item, true)
        if (res.dirPartial) partial = true
        for (const child of res.children) queue.push(child)
        queue.sort(queueOrder)
        if (queue.length > 400000) throw new CapacityError()
      } catch (error) {
        if (error instanceof CapacityError) throw error
        if (getDenied()) throw getDenied()
        signal.throwIfAborted()
        note("directory_error")
        partial = true
      }
      continue
    }
    if (batchHeads && !heads.has(full)) {
      const batchItems: { rel: string; path: string }[] = [{ rel: item.path, path: full }]
      for (let n = 1; n < 32 && n <= queue.length && used + n <= steps; n++) {
        const next = queue[queue.length - n]
        if (next.directory || next.offset || visited.has(next.path)) break
        batchItems.push({ rel: next.path, path: join(base, next.path) })
      }
      const paths = batchItems.map((b) => b.path)
      let befores: (Stats | undefined)[]
      if (options?.checkMany) {
        await authorizeGroup("read", paths)
        befores = await Promise.all(paths.map((p) => lstat(p).catch(() => undefined)))
        for (let i = 0; i < paths.length; i++) {
          const before = befores[i]
          if (before)
            negSnapshots.set(paths[i], { mtimeMs: before.mtimeMs, size: before.size, ctimeMs: before.ctimeMs })
        }
      } else {
        befores = Array.from({ length: paths.length })
        for (let i = 0; i < paths.length; i++) {
          const path = paths[i]
          signal.throwIfAborted()
          await authorize("read", path)
          // Capture identity before another permission callback can mutate the file.
          const before = lstatSync(path, { throwIfNoEntry: false })
          befores[i] = before
          if (before) negSnapshots.set(path, { mtimeMs: before.mtimeMs, size: before.size, ctimeMs: before.ctimeMs })
        }
      }
      const readPromises = paths.map((path, i) =>
        readHead(path, befores[i], verifiedDirs.has(dirname(path))).catch(() => undefined),
      )
      for (let i = 0; i < paths.length; i++) heads.set(paths[i], readPromises[i])
      if (useSlimGraph && paths.length >= 2 && graph.length + paths.length <= 3500) {
        const resolvedHeads = await Promise.all(readPromises)
        signal.throwIfAborted()
        const toParse: { key: string; file: string; content: string }[] = []
        for (let i = 0; i < batchItems.length; i++) {
          const h = resolvedHeads[i]
          const b = batchItems[i]
          if (!h || h.cached.binary || /\.(?:vue|svelte)$/i.test(b.rel)) continue
          const orig = negSnapshots.get(b.path)
          if (orig && (orig.mtimeMs !== h.stat.mtimeMs || orig.size !== h.stat.size || orig.ctimeMs !== h.stat.ctimeMs))
            continue
          const key = `${options?.session ?? ""}\0${base}\0${b.path}\0${h.cached.hash}`
          if (warm?.get(key)) continue
          toParse.push({ key, file: b.rel, content: h.cached.content })
        }
        if (toParse.length) {
          const parsedBatch = parseFilesSlimBatch(toParse, cacheEnabled, maxCacheEntries)
          for (let i = 0; i < toParse.length; i++) slimParsed.set(toParse[i].key, parsedBatch[i])
        }
      }
    } else if (!batchHeads) await authorize("read", full)
    try {
      const fromStart = reqOffset === 0 && sampleMode !== "tail"
      const head = batchHeads ? await heads.get(full) : undefined
      heads.delete(full)
      signal.throwIfAborted()
      const original = negSnapshots.get(full)
      if (
        head &&
        original &&
        (original.mtimeMs !== head.stat.mtimeMs ||
          original.size !== head.stat.size ||
          original.ctimeMs !== head.stat.ctimeMs)
      )
        return stopEarly("stale_cursor")
      if (batchHeads && !head) {
        partial = true
        note("file_error")
        continue
      }
      const [canonical, statInfo] = head
        ? ([full, head.stat] as const)
        : await Promise.all([
            realpath(full),
            fromStart && (useFileCache || usePersistent) ? lstat(full).catch(() => undefined) : undefined,
          ])
      if (canonical !== full) {
        partial = true
        continue
      }
      fileCount++
      if (statInfo && statInfo.isFile() && !statInfo.isSymbolicLink()) {
        negSnapshots.set(full, { mtimeMs: statInfo.mtimeMs, size: statInfo.size, ctimeMs: statInfo.ctimeMs })
      }
      // Persisted declarations describe at most a standard head. The memory
      // cache can also reuse a complete medium-sized file, never a shorter
      // prefix or a larger window for an explicit sample.
      const canCache = fromStart && (readLimit === SAMPLE_BYTES || (statInfo && statInfo.size <= SAMPLE_BYTES))
      const cacheContent = useFileCache && fromStart && statInfo && statInfo.size <= Math.min(readLimit, RELATION_BYTES)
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
          if (!sampled && readLimit < WIDE_BYTES) retry.add(item.path)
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
        head?.cached ??
        (cacheContent && statInfo
          ? sessionFileCache.get(full, statInfo.mtimeMs, statInfo.size, statInfo.ctimeMs)
          : undefined)
      if (cached && (head || !cached.truncated)) {
        if (head && "fresh" in head && cacheContent && !cached.truncated) sessionFileCache.set(full, cached)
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
          if (cacheContent && !isTruncated && fileSize <= RELATION_BYTES) {
            sessionFileCache.set(full, {
              ctimeMs: fstat.ctimeMs,
              mtimeMs: fileMtimeMs,
              size: fileSize,
              hash: contentHash,
              content,
              truncated: isTruncated,
              binary: isBinary,
            })
          }
          negSnapshots.set(full, { mtimeMs: fileMtimeMs, size: fileSize, ctimeMs: fstat.ctimeMs })
        } finally {
          await handle.close()
        }
      }
      if (prior && prior.scope === scopePath && prior.complete && !prior.files.has(item.path)) stalePaths.add(item.path)
      if (
        (cacheEnabled || deepCheck || (cursorMeta.lsp ?? /.(?:py|go|rs)$/i.test(cursorMeta.targetFile ?? ""))) &&
        fromStart &&
        !isBinary
      ) {
        const stamp: FileStamp = {
          relPath: item.path,
          absPath: full,
          mtimeMs: fileMtimeMs,
          size: fileSize,
          hash: contentHash,
          readLimit,
        }
        mappedFiles.set(item.path, stamp)
        if (cacheEnabled) sessionStampStore.recordFile(base, stamp)
      }
      if (isTruncated) {
        note("clipped_windows")
        if (!sampled && readLimit < WIDE_BYTES && !isBinary) retry.add(item.path)
        else partial = true
        if (
          singleFile ||
          sampled ||
          (!graphOnly &&
            intent !== "impact" &&
            intent !== "dependents" &&
            intent !== "architecture" &&
            intent !== "routes" &&
            intent !== "error")
        ) {
          hits.push({
            file: item.path,
            text: `H ${item.path}:1 truncated >${readLimit / 1024}KB`,
            score: item.score - 20,
            conf: "H",
            line: 1,
          })
        }
      }
      if (isBinary) {
        note("binary")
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
      const component = /\.(?:vue|svelte)$/i.test(item.path)
      const parsePath = component ? item.path + ".ts" : item.path
      const needRawLines =
        (format === "default" && (peekLines > 0 || (bareDiscovery && input.peek === undefined && !cacheEnabled))) ||
        intent === "routes" ||
        intent === "architecture" ||
        intent === "error" ||
        discovery ||
        intent === "exports" ||
        (usePersistent && canCache) ||
        (!component && !isTypeScriptLike(parsePath))
      const rawLines = needRawLines ? content.split("\n") : []
      if (format === "default" && (peekLines > 0 || (bareDiscovery && input.peek === undefined && !cacheEnabled)))
        fileLines.set(item.path, rawLines)
      if (component) {
        const masked = extractComponentScripts(
          content,
          intent === "references" || intent === "usages" || intent === "unused"
            ? /\.vue$/i.test(item.path)
              ? "vue"
              : "svelte"
            : undefined,
        )
        if (!masked) continue
        content = masked
        contentHash = hashContent(content)
      }
      const schema = (context || relationships) && intent !== "routes" && item.path.endsWith(".prisma")
      if ((context || relationships) && !isTruncated && (schema || component || isTypeScriptLike(item.path))) {
        windowBytes += Buffer.byteLength(content)
        if (windowBytes <= 16 * WIDE_BYTES) windows.set(item.path, content)
        else {
          partial = true
          note("relationship_limit")
        }
      }
      if (schema) continue
      if (intent === "routes" || intent === "architecture" || intent === "error") {
        if (
          singleFile &&
          intent === "architecture" &&
          isEntryPath(item.path) &&
          !TEST_FILE.test(item.path) &&
          metadataMatch(item.path, "entry")
        ) {
          hits.push({
            file: item.path,
            text: `H ${item.path}:1 entry candidate`,
            line: 1,
            score: item.score,
            conf: "H",
          })
        }
        const hitErrorLines = new Set<number>()
        for (const fh of detectFrameworkHits(parsePath, component ? content.split("\n") : rawLines, intent)) {
          const subject = intent === "error" ? rawLines[fh.line - 1] : fh.label
          if (
            all ||
            matches(subject) ||
            matches(item.path) ||
            (intent === "error" && stackFrames.some((f) => f.file === item.path && f.line === fh.line)) ||
            (intent === "routes" && matches(fh.label.split(" ").at(-1)!))
          ) {
            if (intent === "error") hitErrorLines.add(fh.line)
            hits.push({
              file: item.path,
              text: `H ${item.path}:${fh.line} ${fh.label}`,
              score: item.score + fh.scoreBoost + matchScore(subject) * 6,
              conf: "H",
              line: fh.line,
              symbol: fh.label,
              kind: intent,
            })
          }
        }
        if (intent === "error" && !all) {
          const trimmedErr = input.query.trim()
          const isErrorCode = /^[A-Z][A-Z0-9_]{3,}$/.test(trimmedErr)
          if (isErrorCode && content.includes(trimmedErr)) {
            let found = 0
            for (let li = 0; li < rawLines.length && found < 8; li++) {
              const lineNo = li + 1
              if (hitErrorLines.has(lineNo)) continue
              const rawLine = rawLines[li]
              if (!rawLine.includes(trimmedErr)) continue
              const trimmedLine = rawLine.trim()
              if (
                !trimmedLine ||
                trimmedLine.startsWith("//") ||
                trimmedLine.startsWith("*") ||
                trimmedLine.startsWith("import ")
              )
                continue
              found++
              hits.push({
                file: item.path,
                text: `H ${item.path}:${lineNo} error code ${trimmedErr}`,
                score: item.score + 42,
                conf: "H",
                line: lineNo,
                symbol: trimmedErr,
                kind: "error",
              })
            }
          }
        }
        continue
      }
      if (semantic) {
        if (!isTypeScriptLike(item.path) && !component) {
          note("non_js_ts")
          partial = true
          continue
        }
        windowBytes += Buffer.byteLength(content)
        if (windowBytes > 16 * WIDE_BYTES) throw new CapacityError()
        windows.set(item.path, content)
      }
      const parseCacheKey = `${options?.session ?? ""}\0${base}\0${full}\0${contentHash}`
      const indexed = store ? await store.read(item.path, content) : undefined
      // A persisted graph has no declaration rows. Keep it separate from
      // full parse results so later discovery cannot inherit empty decls.
      if (indexed) hydrateCachedGraph(`facts\0${parseCacheKey}`, indexed, maxCacheEntries)
      const priorGraph = warm?.get(parseCacheKey)
      const preParsed = slimParsed.get(parseCacheKey)
      if (preParsed) slimParsed.delete(parseCacheKey)
      const parsed = priorGraph
        ? { graph: priorGraph, decls: [], incomplete: false, reused: true }
        : preParsed
          ? { ...preParsed, decls: [] }
          : indexed
            ? { graph: indexed, decls: [], incomplete: false, reused: true }
            : useSlimGraph && !component && graph.length < 3500
              ? {
                  ...parseFilesSlimBatch(
                    [{ key: parseCacheKey, file: parsePath, content }],
                    cacheEnabled,
                    maxCacheEntries,
                  )[0],
                  decls: [],
                }
              : parseFile(
                  parseCacheKey,
                  parsePath,
                  component ? content.split("\n") : isTypeScriptLike(parsePath) ? [] : rawLines,
                  content,
                  cacheEnabled,
                  maxCacheEntries,
                )
      if (warm && !parsed.incomplete && !isTruncated) warm.set(parseCacheKey, parsed.graph)
      if (priorGraph) note("graph_hits")
      if (indexed) note("index_hits")
      else if (store && !parsed.incomplete && !isTruncated)
        await store.write(item.path, content, { ...parsed.graph, file: item.path })
      if (parsed.incomplete && !retry.has(item.path)) {
        partial = true
        note("parse_incomplete")
      }
      if (parsed.reused) reused++
      // Graph searches already have their symbols. Only declaration output
      // and the opt-in persistent cache need to walk the source lines again.
      const declLines = discovery || intent === "exports" || (usePersistent && canCache) ? parsed.decls : []
      const fileGraph: GraphFile = { ...parsed.graph, file: item.path, imports: [] }
      linkCachedGraph(fileGraph, parsed.graph)
      if (useGraph || relationships) {
        graph.push(fileGraph)
      }
      if ((useGraph || relationships || intent === "dependents") && negSnapshots.has(full)) confirmed.add(full)
      const collectedDecls: PersistedDecl[] = []

      let docIndex = rankConcept ? addConceptDocs(conceptDocs, parsed.graph, rawLines, declLines) : -1
      for (const [i, decl] of declLines) {
        const index = docIndex++
        if (usePersistent && canCache) {
          collectedDecls.push({ line: i + 1, kind: decl.kind, name: decl.name, exported: decl.exported })
        }
        if (!discovery && intent !== "exports") continue
        if (exportedOnly && !decl.exported) continue
        if (kinds.size && !kinds.has(decl.kind.toLowerCase())) continue
        if (
          suggestDiscovery &&
          !hits.length &&
          (!correction || supportingFile(correction.file) > supportingFile(item.path)) &&
          typoScore(terms[0], decl.name)
        ) {
          correction = { symbol: decl.name, file: item.path, line: i + 1 }
        }
        const raw = rawLines[i]
        const line = raw.trim().slice(0, 512)
        const weight = item.score + (focus.test(line) ? 6 : 0)
        const topLevel = raw === raw.trimStart() && (!/^(const|let|var)$/.test(decl.kind) || decl.exported)
        const nameScore = matchScore(decl.name)
        const exactBonus = terms.includes(decl.name.toLowerCase()) ? 24 : 0
        const included =
          nameScore > 0 ||
          (intent === "exports" && wildcard) ||
          (matchMode !== "exact" &&
            topLevel &&
            (matches(item.path) || (all && (intent === "understand" ? isEntryPath(item.path) : focus.test(line))))) ||
          (intent === "understand" && all && decl.name === "main")
        const candidate = rankConcept && index < conceptDocs.length
        if (included || candidate) {
          const detail = showSignatures && decl.signature ? ` — ${decl.signature}` : ""
          const hit: Hit = {
            file: item.path,
            text: `H ${item.path}:${i + 1} ${decl.kind} ${decl.name}${detail}`,
            score: weight + 10 + nameScore * 16 + exactBonus,
            conf: "H",
            line: i + 1,
            symbol: decl.name,
            kind: "decl",
          }
          if (candidate) conceptCandidates.set(index, { hit, included })
          else hits.push(hit)
        }
      }

      const collectedImports: PersistedImport[] = []
      if (zoom === 2 || isRelIntent || (usePersistent && canCache)) {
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
        if (zoom === 2 || isRelIntent) {
          const destinations = new Map<string, string>()
          for (const imp of imports) {
            const resolved = await resolveImport(item.path, imp.specifier)
            if (!resolved) unresolved++
            if (useGraph || relationships) fileGraph.imports.push({ ...imp, target: resolved })
            if (graphOnly) continue
            if (resolved && !imp.typeOnly && !imp.reexport)
              for (const binding of imp.bindings ?? []) {
                if (!binding.typeOnly && binding.original !== "*") destinations.set(binding.local, resolved)
              }
            const relLabel = imp.reexport ? "re-exports" : "imports"
            if (intent === "dependencies") {
              if (
                all ||
                matches(item.path) ||
                imp.aliases?.some(matches) ||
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
            if (intent === "dependents" || intent === "impact") {
              const tf = cursorMeta.targetFile
              const matchesTargetFile = (path?: string) =>
                !tf || (path !== undefined && (path === tf || path.endsWith("/" + tf)))
              const hitsTarget =
                (!tf || (item.path !== tf && !item.path.endsWith("/" + tf))) &&
                matchesTargetFile(resolved) &&
                (tf
                  ? Boolean(resolved) && (all || matches(resolved!) || imp.aliases?.some(matches))
                  : all || matches(imp.specifier) || (resolved && matches(resolved)) || imp.aliases?.some(matches))
              if (hitsTarget) {
                const target = resolved ?? imp.specifier
                const isTest = intent === "impact" && TEST_FILE.test(item.path)
                const conf: "R" | "H" = isTest || !resolved ? "H" : "R"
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
              if (
                resolved &&
                (cursorMeta.targetFile
                  ? item.path === cursorMeta.targetFile || resolved === cursorMeta.targetFile
                  : all || matches(item.path) || matches(resolved))
              ) {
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
          if (
            (zoom === 2 && discovery && !kinds.size && !exportedOnly) ||
            (intent === "impact" && singleFile && !cursorMeta.targetFile)
          ) {
            for (const { name, line, col, receiver, reference, local } of hydrateGraphFile(parsed.graph).calls) {
              if (reference) continue
              if (intent === "impact" && !receiver) continue
              const fnScore = matchScore(name)
              if (!fnScore) continue
              const exactBonus = terms.includes(name.toLowerCase()) ? 12 : 0
              const isTest = intent === "impact" && TEST_FILE.test(item.path)
              hits.push({
                file: item.path,
                line,
                col,
                symbol: name,
                expectedFile: local ? item.path : receiver ? undefined : destinations.get(name),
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
    } catch (error) {
      if (error instanceof CapacityError) throw error
      if (getDenied()) throw getDenied()
      signal.throwIfAborted()
      note("file_error")
      partial = true
    }
  }
  signal.throwIfAborted()

  if (conceptCandidates.size) {
    const scores = conceptScores(input.query.slice(0, 200), conceptDocs)
    for (const [index, { hit, included }] of conceptCandidates) {
      if (!included && !scores[index]) continue
      const boost = (scores[index] ?? 0) * 3
      if (explain) Object.assign(hit, { conceptBoost: boost })
      hit.score += boost
      hits.push(hit)
    }
  }
  if (
    !queue.length &&
    ((useGraph && graph.length) || (intent === "dependents" && fileCount > 0) || (relationships && windows.size))
  ) {
    // Recheck the contributing inputs after the last read. A changed input
    // invalidates the combined result even when a query fits on one page.
    // Keep permission requests sequential. Batch only the authorized metadata
    // reads; directory listings for deep checks stay bounded to one at a time.
    const batch: [string, PathSnapshot][] = []
    const dirOpts = {
      intent,
      eligible,
      layout,
      semantic: Boolean(semantic),
      context,
      relationships,
    }
    const unchanged = async () => {
      if (options?.checkMany)
        await authorizeGroup(
          "glob",
          batch.map(([path]) => path),
        )
      const current = await Promise.all(batch.map(([path, saved]) => snapshot(path, saved.entries !== undefined)))
      signal.throwIfAborted()
      for (let i = 0; i < batch.length; i++) {
        const [path, saved] = batch[i]
        const now = current[i]
        const same =
          now.entries === saved.entries &&
          now.mtimeMs === saved.mtimeMs &&
          now.size === saved.size &&
          (saved.ctimeMs === undefined || now.ctimeMs === saved.ctimeMs)
        if (same) continue
        if (
          !deepCheck &&
          saved.entries === undefined &&
          saved.eligible !== undefined &&
          saved.dirPath !== undefined &&
          now.mtimeMs !== -1
        ) {
          const sig = await dirEligibleSignature(path, saved.dirPath, dirOpts)
          signal.throwIfAborted()
          if (sig === saved.eligible) {
            saved.mtimeMs = now.mtimeMs
            saved.size = now.size
            saved.ctimeMs = now.ctimeMs
            continue
          }
        }
        return false
      }
      return true
    }
    for (const [path, saved] of negSnapshots) {
      if (!options?.checkMany) await authorize("glob", path)
      batch.push([path, saved])
      if (batch.length === 32 || saved.entries !== undefined) {
        if (!(await unchanged())) return stopEarly("stale_cursor")
        batch.length = 0
      }
    }
    if (batch.length && !(await unchanged())) return stopEarly("stale_cursor")
    if (!partial && !retry.size && !resumed) warm?.publish(false)
  }
  if (queue.length || resumed || partial) warm?.publish(true)
  let clarification =
    resumed?.ambiguity ??
    (!queue.length && graph.length && matchMode === "exact"
      ? ambiguity(graph, {
          query: input.query,
          intent,
          match: matchMode,
          targetFile: cursorMeta.targetFile,
          to: cursorMeta.to,
          toFile: cursorMeta.toFile,
          exported: exportedOnly,
          kind: rawKind,
        })
      : undefined)
  const suggestions: { symbol: string; file: string; line: number }[] = []
  if (correction && !partial && !queue.length && !hits.length && !retry.size && !emitted.size && !cursorMeta.shard) {
    suggestions.push(correction)
  }
  const resolveTargetPath = (
    raw: string | undefined,
    candidates: string[],
  ): {
    resolved?: string
    ambiguous?: string[]
    missing?: string
  } => {
    if (!raw) return {}
    const norm = normalizePosix(raw.trim()).replace(/^\.\//, "")
    if (!norm) return {}
    if (candidates.includes(norm)) return { resolved: norm }
    let matchesList = candidates.filter((f) => f === norm || f.endsWith("/" + norm))
    if (!matchesList.length) {
      const lower = norm.toLowerCase()
      matchesList = candidates.filter((f) => f.toLowerCase() === lower || f.toLowerCase().endsWith("/" + lower))
    }
    if (matchesList.length === 1) return { resolved: matchesList[0] }
    if (matchesList.length > 1) {
      const primary = matchesList.filter((f) => !supportingFile(f))
      if (primary.length === 1) return { resolved: primary[0] }
      return { ambiguous: matchesList.slice(0, 3) }
    }
    return { missing: norm }
  }
  let targetFileInvalid = false
  if (
    cursorMeta.targetFile &&
    !queue.length &&
    intent !== "module-path" &&
    (semantic || context || useGraph || intent === "dependents")
  ) {
    const knownFiles = graph.length
      ? graph.map((f) => f.file)
      : windows.size
        ? [...windows.keys()]
        : [...mappedFiles.keys()]
    const res = resolveTargetPath(cursorMeta.targetFile, knownFiles)
    if (res.resolved) {
      cursorMeta.targetFile = res.resolved
    } else if (res.ambiguous) {
      targetFileInvalid = true
      hits.length = 0
      clarification = `Ambiguous target file (${res.ambiguous.join(", ")}); use repository-relative path`
    } else if (res.missing) {
      targetFileInvalid = true
      hits.length = 0
      clarification = `Target file '${res.missing}' not found in scanned files; check path or omit scope`
    }
  }
  const trimmedQuery = input.query.trim()
  const isSimpleSymbol = !wildcard && /^[A-Za-z_$][\w$.@:-]*$/.test(trimmedQuery)
  if (semantic && !queue.length && windows.size && !targetFileInvalid) {
    const report = (test: (name: string) => boolean) =>
      semanticReport(
        windows,
        graph,
        semantic,
        test,
        depth,
        signal,
        cursorMeta.targetFile,
        cursorMeta.expression,
        exportedOnly,
        kinds,
      )
    if (isSimpleSymbol && matchMode === "auto") {
      const exactHits = report((s) => s === trimmedQuery || s.endsWith("." + trimmedQuery))
      if (exactHits.length) {
        for (const hit of exactHits) hits.push(hit)
      } else {
        for (const hit of report((s) => matches(s))) hits.push(hit)
      }
    } else {
      for (const hit of report((s) => wildcard || matches(s))) hits.push(hit)
    }
    if (intent === "flow" && !hits.length && !clarification && isSimpleSymbol) {
      const targetFiles = cursorMeta.targetFile
        ? [cursorMeta.targetFile]
        : graph
            .filter((f) => f.symbols.some((s) => s.name === trimmedQuery || s.name.endsWith("." + trimmedQuery)))
            .map((f) => f.file)
      const fnShort = trimmedQuery.split(".").at(-1)!
      const escapedFn = fnShort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const paramRe = new RegExp(
        `(?:function\\s+${escapedFn}|\\b${escapedFn}\\s*=\\s*(?:async\\s*)?|\\b${escapedFn})\\s*(?:<[^>]*>)?\\s*\\(([^)]{1,240})\\)`,
      )
      for (const tf of targetFiles) {
        const src = windows.get(tf)
        if (!src) continue
        const m = paramRe.exec(src)
        if (!m) continue
        const params = m[1]
          .split(",")
          .map((p) =>
            p
              .trim()
              .replace(/^(?:public|private|protected|readonly)\s+/, "")
              .replace(/^\.\.\./, "")
              .split(/[:=?]/)[0]
              .trim(),
          )
          .filter((p) => /^[A-Za-z_$][\w$]*$/.test(p))
        if (params.length) {
          clarification = cursorMeta.expression
            ? `No value flow for expression '${cursorMeta.expression}' in ${trimmedQuery}; available parameters: ${params.join(", ")}`
            : `No value flow in ${trimmedQuery}; provide expression:'${params[0]}' (available parameters: ${params.join(", ")})`
          break
        }
      }
    }
    // Reuse authorized windows and the exact same semantic filters. Never
    // turn a near match into evidence or suggest before traversal finishes.
    if (
      cursorMeta.suggestDefinitions &&
      !hits.length &&
      !partial &&
      !retry.size &&
      !emitted.size &&
      !cursorMeta.shard
    ) {
      const term = input.query.toLowerCase()
      for (const mode of ["prefix", "fuzzy"] as const) {
        // Score once per name, not once per comparison. Include compound
        // suffixes (loadCartoConfig for CartoConfig) in the prefix pass.
        const scores = new Map<string, number>()
        const scoreName = (name: string) => {
          const known = scores.get(name)
          if (known !== undefined) return known
          const score =
            mode === "prefix" ? definitionPrefix(term, name) : typoScore(term, name) || scoreTerm(term, name, mode)
          scores.set(name, score)
          return score
        }
        const candidates = report((name) => scoreName(name) > 0)
        candidates.sort(
          (a, b) =>
            (mode === "prefix" ? supportingFile(a.file) - supportingFile(b.file) : 0) ||
            scoreName(b.symbol ?? "") - scoreName(a.symbol ?? "") ||
            supportingFile(a.file) - supportingFile(b.file) ||
            compare(a.file, b.file) ||
            (a.line ?? 0) - (b.line ?? 0) ||
            compare(a.symbol ?? "", b.symbol ?? ""),
        )
        for (const { symbol, file, line } of candidates) {
          if (!symbol || !line) continue
          // Collapse overloads and helper copies, not independent modules.
          if (suggestions.some((s) => s.symbol === symbol && (s.file === file || supportingFile(file)))) continue
          suggestions.push({ symbol, file, line: line + (lineOffsets.get(file) ?? 0) })
          if (suggestions.length === 3) break
        }
        if (suggestions.length) break
      }
    }
  } else if (context && !queue.length && graph.length && !targetFileInvalid) {
    const report = assembleContext(graph, windows, {
      query: input.query.trim(),
      depth,
      targetFile: cursorMeta.targetFile,
      to: cursorMeta.to,
      toFile: cursorMeta.toFile,
      score: matchScore,
      kinds,
      exportedOnly,
      isEntryPath,
      signal,
      relationships: options?.relationshipHits ?? relationshipHits,
    })
    hits.push(...report.hits)
    if (report.hint) clarification = report.hint
    if (report.clipped) {
      partial = true
      note("context_limit")
    }
  } else if (useGraph && !queue.length && graph.length && !targetFileInvalid) {
    let ranges: Map<string, [number, number][]> | undefined
    const graphMatch =
      (matchMode === "exact" && graphOnly) || intent === "module-path" || intent === "path"
        ? (s: string) => s === input.query.trim()
        : matches
    if (review && diff) {
      for (let i = 0; i < graph.length; i++) graph[i] = hydrateGraphFile(graph[i])
    }
    const report =
      review && diff
        ? await reviewDiff({
            base,
            diff,
            graph,
            visibleChanges,
            signal,
            authorize,
            matches: graphMatch,
            wildcard,
            targetFile: cursorMeta.targetFile,
            kinds,
            exportedOnly,
            unavailable: () => {
              partial = true
              note("diff_unavailable")
            },
          })
        : undefined
    if (report) {
      ranges = report.ranges
      hits.push(...report.hits)
    }
    const endpoint = (raw: string) => {
      const path = normalizePosix(raw.trim()).replace(/^\.\//, "")
      if (!path) return undefined
      if (graph.some((f) => f.file === path)) return path
      const stem = (file: string) => file.replace(/\.[cm]?[jt]sx?$/i, "")
      const match = (file: string, target: string) =>
        file === target ||
        file.endsWith("/" + target) ||
        stem(file) === stem(target) ||
        stem(file).endsWith("/" + stem(target))
      let candidates = graph.filter((f) => match(f.file, path))
      if (!candidates.length) {
        const lower = path.toLowerCase()
        candidates = graph.filter((f) => match(f.file.toLowerCase(), lower))
      }
      if (candidates.length > 1) {
        const primary = candidates.filter((f) => !supportingFile(f.file))
        if (primary.length === 1) return primary[0].file
        clarification = `Ambiguous module (${candidates
          .slice(0, 3)
          .map((c) => c.file)
          .join(", ")}); use repository-relative paths`
      }
      return candidates.length === 1 ? candidates[0].file : undefined
    }
    const fromFile =
      intent === "module-path" ? endpoint(cursorMeta.from ?? cursorMeta.targetFile ?? input.query) : undefined
    const endFile = intent === "module-path" ? endpoint(cursorMeta.toFile ?? cursorMeta.to ?? "") : undefined
    const listCycles =
      intent === "cycles" &&
      /^(?:(?:find|show|list|check|detect) )?(?:all )?(?:(?:import|module|dependency) )?(?:cycles?|circular(?: (?:dependencies|imports))?|all)\??$/i.test(
        input.query.trim(),
      )
    if (intent === "cycles") {
      const local = new Set(graph.map((f) => f.file))
      diagnostics.value_edges = graph.reduce(
        (n, f) => n + f.imports.filter((i) => !i.typeOnly && i.target && local.has(i.target)).length,
        0,
      )
    }
    const exactGraphQuery =
      (matchMode === "exact" && graphOnly) || intent === "module-path" || intent === "path" ? trimmedQuery : undefined
    const tryExactFirst =
      !exactGraphQuery &&
      matchMode === "auto" &&
      isSimpleSymbol &&
      (intent === "callers" ||
        intent === "callees" ||
        intent === "references" ||
        intent === "trace" ||
        intent === "call-tree" ||
        intent === "impact" ||
        intent === "tests")
    const runAnalyze = (exact?: string) =>
      analyze(
        graph,
        intent as GraphIntent | "dependents" | "impact",
        exact ? (s) => s === exact || s.endsWith("." + exact) : graphMatch,
        depth,
        changedFiles,
        wildcard || listCycles,
        fromFile ?? cursorMeta.targetFile,
        kinds,
        exportedOnly,
        {
          to: endFile ?? cursorMeta.to,
          toFile: endFile ?? cursorMeta.toFile,
          signal,
          ranges,
          exactQuery: exact,
          termMatcher: exact ? undefined : { terms, mode: matchMode, strict },
        },
      )
    let edges =
      intent === "module-path" && (!fromFile || !endFile)
        ? []
        : tryExactFirst
          ? runAnalyze(trimmedQuery)
          : runAnalyze(exactGraphQuery)
    if (tryExactFirst && !edges.length) {
      edges = runAnalyze(undefined)
    }
    if (intent === "dependents" && cursorMeta.targetFile) {
      edges = edges.filter((e) => e.file !== cursorMeta.targetFile)
    }
    if (intent === "module-path" && !edges.length && !clarification) {
      const rawFrom = cursorMeta.targetFile ?? input.query
      const rawTo = cursorMeta.toFile ?? cursorMeta.to ?? ""
      clarification =
        !fromFile && !endFile
          ? `Module endpoints missing (${rawFrom}, ${rawTo}); pass source in query/targetFile and destination in toFile`
          : !fromFile
            ? `Source module missing (${rawFrom}); pass repository-relative source path in query or targetFile`
            : !endFile
              ? `Destination module missing (${rawTo}); pass repository-relative destination path in toFile`
              : `No static import path from ${fromFile} to ${endFile} within ${depth} hops; check dynamic loading and aliases`
    }
    if (intent === "dependents" && input.targetFile) {
      edges = edges.filter((e) => e.file !== input.targetFile)
    }
    for (const edge of edges) hits.push(edge)
    if (intent === "path" && !edges.length && !clarification && !retry.size && !wildcard && cursorMeta.to) {
      for (let i = 0; i < graph.length; i++) graph[i] = hydrateGraphFile(graph[i])
      const start = input.query.trim()
      const destination = cursorMeta.to
      const accepts = (file: GraphFile) => !cursorMeta.targetFile || file.file === cursorMeta.targetFile
      const acceptsTo = (file: GraphFile) => !cursorMeta.toFile || file.file === cursorMeta.toFile
      const fileStem = (file: string) =>
        file
          .split("/")
          .at(-1)
          ?.replace(/\.[cm]?[jt]sx?$/i, "") ?? ""
      const pickUnique = (list: GraphFile[]) => {
        if (list.length <= 1) return list
        const primary = list.filter((f) => !supportingFile(f.file))
        return primary.length === 1 ? primary : list
      }
      const matchFilesByStem = (name: string, filter: (f: GraphFile) => boolean) => {
        const norm = normalizePosix(name).replace(/^\.\//, "")
        const baseName = fileStem(norm)
        if (!baseName) return []
        let found = graph.filter((f) => filter(f) && (f.file === norm || fileStem(f.file) === baseName))
        if (!found.length) {
          const lower = baseName.toLowerCase()
          found = graph.filter((f) => filter(f) && fileStem(f.file).toLowerCase() === lower)
        }
        return pickUnique(found)
      }
      const named = graph.some(
        (f) => accepts(f) && f.calls.some((c) => c.owner === start || c.owner.endsWith(`.${start}`)),
      )
      // Event/command modules often name the file after the event (messageCreate.ts)
      // and export execute(), run(), default, or top-level listener calls.
      const handlers = matchFilesByStem(start, (f) => accepts(f) && f.calls.length > 0)
      const origin = handlers.length === 1 ? handlers[0].file : undefined
      const originHasExecute = origin ? handlers[0].calls.some((c) => /(?:^|\.)execute$/.test(c.owner)) : false
      let classes = pickUnique(
        graph.filter((f) => acceptsTo(f) && f.classes?.some((c) => c.name === destination && !c.interface)),
      )
      if (!classes.length) {
        const lower = destination.toLowerCase()
        classes = pickUnique(
          graph.filter((f) => acceptsTo(f) && f.classes?.some((c) => c.name.toLowerCase() === lower && !c.interface)),
        )
      }
      const destClassName =
        classes.length === 1
          ? (classes[0].classes?.find((c) => c.name.toLowerCase() === destination.toLowerCase() && !c.interface)
              ?.name ?? destination)
          : destination
      const destFiles = classes.length ? classes : matchFilesByStem(destination, acceptsTo)
      const destFile = destFiles.length === 1 ? destFiles[0].file : undefined
      const methods =
        classes.length === 1
          ? classes[0].symbols
              .filter((s) => s.name.startsWith(destClassName + ".") && s.staticMember !== undefined)
              .map((s) => s.name)
          : []
      const originExported = origin
        ? new Set(handlers[0].symbols.filter((s) => s.exported || s.default).map((s) => s.name))
        : new Set<string>()
      const originRoots = origin
        ? originHasExecute
          ? [(s: string) => s === "execute"]
          : originExported.size
            ? [(s: string) => originExported.has(s)]
            : [(s: string) => s === "<module>"]
        : []
      const routes: ReturnType<typeof analyze>[] = []
      if (origin) {
        for (const rootMatch of originRoots) {
          const found = analyze(graph, "path", rootMatch, depth, changedFiles, false, origin, kinds, exportedOnly, {
            to: destination,
            toFile: cursorMeta.toFile,
            signal,
          })
          if (found.length) {
            routes.push(found)
            break
          }
        }
      }
      // Retain only a connected chain of calls to a method, constructor, or
      // exported symbol in the unique destination class/module. Receiver
      // resolution may be heuristic at any hop.
      if (!routes.length && (methods.length || origin || destFile)) {
        const goals = new Set(methods.map((method) => `${classes[0].file}:${method}`))
        if (classes.length === 1) goals.add(`${classes[0].file}:${destClassName}`)
        if (destFile) {
          for (const s of destFiles[0].symbols) {
            if (s.exported || s.name === destination || s.name.startsWith(destClassName + "."))
              goals.add(`${destFile}:${s.name}`)
          }
        }
        if (origin)
          for (const f of graph)
            if (acceptsTo(f)) for (const s of f.symbols) if (s.name === destination) goals.add(`${f.file}:${s.name}`)
        if (goals.size) {
          const attempts: [(s: string) => boolean, string | undefined][] = []
          if (named) attempts.push([graphMatch, cursorMeta.targetFile])
          for (const rootMatch of originRoots) attempts.push([rootMatch, origin])
          for (const [rootMatch, fromTarget] of attempts) {
            const tree = analyze(
              graph,
              "call-tree",
              rootMatch,
              depth,
              changedFiles,
              false,
              fromTarget,
              kinds,
              exportedOnly,
              { signal },
            )
            const reached = new Map<string, typeof tree>()
            for (const edge of tree.sort((a, b) => (a.hop ?? 1) - (b.hop ?? 1))) {
              if (!edge.target || !edge.hop) continue
              const prefix = edge.hop === 1 ? [] : reached.get(`${edge.file}:${edge.symbol}`)
              if (!prefix || prefix.length !== edge.hop - 1) continue
              const path = [...prefix, edge]
              if (goals.has(edge.target)) {
                routes.push(path)
                break
              }
              if (!reached.has(edge.target)) reached.set(edge.target, path)
            }
            if (routes.length) break
          }
        }
      }
      if (routes.length) {
        for (const edge of routes[0])
          hits.push({ ...edge, conf: "H", text: edge.text.replace(/^R /, "H ") + " (inferred endpoint)" })
        clarification = "Endpoint inferred from a handler file or class member; verify the named endpoints"
      } else if (origin && destFile && origin !== destFile && !kinds.size && !exportedOnly) {
        const imports = analyze(
          graph,
          "module-path",
          (s) => s === origin,
          depth,
          changedFiles,
          false,
          origin,
          new Set(),
          false,
          { to: destFile, toFile: destFile, signal },
        )
        const dynamicHits: Hit[] = []
        const genericMethods = new Set([
          "get",
          "set",
          "has",
          "add",
          "delete",
          "clear",
          "run",
          "init",
          "start",
          "stop",
          "on",
          "off",
          "once",
          "emit",
          "send",
          "reply",
          "fetch",
          "log",
          "warn",
          "error",
          "info",
          "debug",
          "map",
          "filter",
          "forEach",
          "push",
          "pop",
          "then",
          "catch",
          "finally",
          "toString",
          "valueOf",
          "keys",
          "values",
          "entries",
        ])
        const normToken = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
        const destTokens = new Set<string>()
        const clsToken = normToken(destClassName)
        if (clsToken.length >= 3) {
          destTokens.add(clsToken)
          const stripped = clsToken.replace(/(?:manager|service|controller|handler|store|client|engine)$/, "")
          if (stripped.length >= 3) destTokens.add(stripped)
        }
        const stemToken = normToken(fileStem(destFile))
        if (stemToken.length >= 3) {
          destTokens.add(stemToken)
          const stripped = stemToken.replace(/(?:manager|service|controller|handler|store|client|engine)$/, "")
          if (stripped.length >= 3) destTokens.add(stripped)
        }
        const destDir = destFile.split("/").slice(-2, -1)[0]
        if (destDir) {
          const dt = normToken(destDir)
          if (dt.length >= 4 && !/^(?:src|lib|app|core|utils|helpers|managers|services|events|commands)$/.test(dt))
            destTokens.add(dt)
        }
        const destMethodNames = new Set(methods.map((m) => m.slice(m.lastIndexOf(".") + 1).split("@")[0]))
        const byFile = new Map(graph.map((f) => [f.file, f]))
        const originGraph = byFile.get(origin)
        if (originGraph) {
          const scanQueue: { file: GraphFile; hop: number; ownerFilter?: (owner: string) => boolean }[] = [
            {
              file: originGraph,
              hop: 1,
              ownerFilter: originHasExecute
                ? (o) => /(?:^|\.)execute$/.test(o)
                : originExported.size
                  ? (o) => originExported.has(o)
                  : undefined,
            },
          ]
          const seenFiles = new Set<string>([origin])
          for (const entry of scanQueue) {
            for (const call of entry.file.calls) {
              if (call.reference) continue
              if (entry.ownerFilter && !entry.ownerFilter(call.owner)) continue
              const propChain = call.propertyPath
              if (propChain?.length) {
                const propTokens = propChain.map(normToken)
                const propMatch = propTokens.some((pt) =>
                  [...destTokens].some((dt) => pt.length >= 3 && (pt === dt || pt.includes(dt) || dt.includes(pt))),
                )
                const methodMatch = destMethodNames.has(call.name) && !genericMethods.has(call.name)
                if (propMatch || (methodMatch && propChain.length >= 1)) {
                  const targetMethod = destMethodNames.has(call.name)
                    ? `${destFile}:${destClassName}.${call.name}`
                    : `${destFile}:${destClassName}`
                  const recvLabel = call.receiver ?? propChain.join(".")
                  dynamicHits.push({
                    file: entry.file.file,
                    line: call.line,
                    col: call.col,
                    symbol: call.owner,
                    target: targetMethod,
                    kind: "calls",
                    conf: "H",
                    hop: entry.hop,
                    score: (propMatch ? 88 : 74) - entry.hop * 4,
                    text: `H ${entry.file.file}:${call.line} hop=${entry.hop} ${call.owner} calls? ${targetMethod} (dynamic receiver ${recvLabel})`,
                  })
                }
              }
            }
            if (entry.hop < Math.min(depth, 2)) {
              for (const imp of entry.file.imports) {
                if (imp.typeOnly || !imp.target || seenFiles.has(imp.target)) continue
                const nextFile = byFile.get(imp.target)
                if (nextFile) {
                  seenFiles.add(imp.target)
                  scanQueue.push({ file: nextFile, hop: entry.hop + 1 })
                }
              }
            }
          }
        }
        if (dynamicHits.length) {
          hits.push(...dynamicHits.slice(0, 6))
          clarification = "Dynamic receiver candidate(s) via injected property; verify runtime binding"
        } else {
          for (const edge of imports)
            hits.push({ ...edge, conf: "H", text: edge.text.replace(/^R /, "H ") + " (import only)" })
          clarification = imports.length
            ? "Import chain only; runtime calls unverified"
            : `No static route between ${origin} and ${destFile}; check runtime registration or injected receivers`
        }
      } else if (classes.length || handlers.length || destFiles.length)
        clarification =
          "No resolved path. Specify the handler and Class.method with targetFile/toFile, or trace the destination."
    }
    if (report) hits.push(...testLinks(report.roots, edges))
  }
  if (relationships && !queue.length && !retry.size && windows.size) {
    signal.throwIfAborted()
    for (const hit of relationshipHits(windows, graph, (s) => all || matches(s), cursorMeta.targetFile, intent))
      hits.push(hit)
  }
  if (!queue.length && retry.size) {
    widened = true
    cursorMeta.wide = true
    for (const path of retry) {
      visited.delete(path)
      queue.push({ path, directory: false, score: score(path), priority: prioritize(path, false) })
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
  if (
    (cursorMeta.lsp ?? /.(?:py|go|rs)$/i.test(cursorMeta.targetFile ?? "")) &&
    lspBridge?.discovery &&
    (intent === "references" || intent === "callers") &&
    !queue.length &&
    graph.length &&
    !sampled &&
    !wildcard
  ) {
    for (let i = 0; i < graph.length; i++) graph[i] = hydrateGraphFile(graph[i])
    hits.push(
      ...(await discoverLsp({
        provider: lspBridge.discovery,
        intent,
        graph,
        hits,
        signal,
        authorize,
        stamps: mappedFiles,
        symbol: input.query.trim(),
        targetFile: cursorMeta.targetFile,
        exportedOnly,
        kinds,
      })),
    )
    signal.throwIfAborted()
  }
  if (!context && lspBridge && hits.length > 0) {
    await promoteHitsWithLsp(base, hits, lspBridge, signal)
    signal.throwIfAborted()
  }

  if (intent === "architecture" && !singleFile && all && !resumed) {
    const subsystems = new Map<string, number>()
    const seenPaths = new Set<string>(visited)
    for (const item of queue) seenPaths.add(item.path)
    for (const rel of seenPaths) {
      const segs = rel.split("/")
      if (segs.length >= 3 && /^(?:src|lib|app|packages|apps|cmd)$/i.test(segs[0])) {
        const sub = `${segs[0]}/${segs[1]}`
        subsystems.set(sub, (subsystems.get(sub) ?? 0) + 1)
      }
    }
    for (const [sub, count] of [...subsystems.entries()]
      .sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))
      .slice(0, 12)) {
      hits.push({
        file: sub,
        dir: true,
        kind: "subsystem",
        symbol: sub,
        conf: "D",
        score: 18 + Math.min(12, count),
        text: `D ${sub}/ subsystem (${count} ${count === 1 ? "file" : "files"})`,
      })
    }
  }
  if (intent === "dependents" && !queue.length && hits.length > 1) {
    const grouped = new Map<string, { hit: Hit; lines: number[] }>()
    const passthrough: Hit[] = []
    for (const hit of hits) {
      if (hit.kind !== "import" || !hit.target || !hit.line) {
        passthrough.push(hit)
        continue
      }
      const key = `${hit.file}\0${hit.target}\0${hit.conf ?? ""}`
      const existing = grouped.get(key)
      if (!existing) {
        grouped.set(key, { hit, lines: [hit.line] })
      } else {
        if (!existing.lines.includes(hit.line)) existing.lines.push(hit.line)
        if (hit.line < (existing.hit.line ?? hit.line)) existing.hit = hit
      }
    }
    hits.length = 0
    hits.push(...passthrough)
    for (const { hit, lines } of grouped.values()) {
      if (lines.length > 1) {
        lines.sort((a, b) => a - b)
        hit.line = lines[0]
        hit.text = `${hit.text.replace(/:\d+/, `:${lines[0]}`)} (lines ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", ..." : ""})`
      }
      hits.push(hit)
    }
  }

  if (isAdaptive && bytes < ceilingBytes) {
    const hCount = hits.filter((h) => h.conf === "H").length
    if (
      isBroadIntent ||
      hits.length > maxRows ||
      hCount >= 6 ||
      hits.some((h) => Buffer.byteLength(h.text) + 96 > bytes)
    ) {
      bytes = ceilingBytes
      maxRows = ceilingRows
    }
  }

  const trimmedSymbolQuery = input.query.trim()
  const isSymbolQuery =
    !all && !wildcard && !cursorMeta.to && !resumed && /^[A-Za-z_$][\w$.@:-]*$/.test(trimmedSymbolQuery)
  if (
    intent === "impact" &&
    isSymbolQuery &&
    !singleFile &&
    !cursorMeta.targetFile &&
    cochangeOpt !== true &&
    !queue.length &&
    hits.length > 0 &&
    hits.every((h) => h.symbol?.startsWith("co-changed:"))
  ) {
    let hasSymbol = false
    for (let i = 0; i < graph.length; i++) {
      const f = hydrateGraphFile(graph[i])
      graph[i] = f
      if (f.symbols.some((s) => s.name === trimmedSymbolQuery || s.name.endsWith(`.${trimmedSymbolQuery}`))) {
        hasSymbol = true
        break
      }
    }
    if (!hasSymbol) hits.length = 0
  }

  bytes = Math.min(ceilingBytes, Math.max(bytes, minBytes))
  const identity = (h: Hit) =>
    JSON.stringify([h.file, h.line, h.col, h.kind, h.symbol, h.target, h.hop, h.kind ? undefined : h.text])
  const filterTestIntents = new Set<Intent>([
    "callers",
    "usages",
    "references",
    "trace",
    "callees",
    "call-tree",
    "dependents",
    "impact",
    "path",
    "module-path",
    "unused",
    "unused-exports",
    "health",
    "modules",
    "boundaries",
    "diagram",
    "architecture",
    "routes",
  ])
  const allRanked = [...new Map(hits.map((h) => [identity(h), h])).values()]
    .filter((h) => !emitted.has(identity(h)))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.conf === "R") - Number(a.conf === "R") ||
        (filterTestIntents.has(intent) || intent === "definitions"
          ? supportingFile(a.file) - supportingFile(b.file)
          : 0) ||
        compare(a.file, b.file) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        (a.col ?? 0) - (b.col ?? 0) ||
        compare(a.text, b.text),
    )
  let excludedTests = 0
  let onlyTestMatches = false
  const includeTests = cursorMeta.includeTests ?? options?.defaultIncludeTests ?? true
  const shouldHideTests =
    (cursorMeta.includeTests === false || (!includeTests && filterTestIntents.has(intent))) &&
    intent !== "tests" &&
    !(scopePath && TEST_FILE.test(scopePath)) &&
    !(cursorMeta.targetFile && TEST_FILE.test(cursorMeta.targetFile)) &&
    !(cursorMeta.toFile && TEST_FILE.test(cursorMeta.toFile))
  let ranked = allRanked
  if (shouldHideTests && allRanked.length) {
    const prodHits = allRanked.filter((h) => !TEST_FILE.test(h.file))
    const testHits = allRanked.filter((h) => TEST_FILE.test(h.file))
    if (prodHits.length && testHits.length) {
      ranked = prodHits
      excludedTests = testHits.length
    } else if (!prodHits.length && testHits.length) {
      onlyTestMatches = true
    }
  }
  const sorted = graphOnly ? ranked : diversify(ranked, singleFile, maxRows)
  if (intent === "definitions" && matchMode === "exact" && !cursorMeta.targetFile && !queue.length && !clarification) {
    const choices = [...new Set(sorted.filter((hit) => hit.kind === "definition").map((hit) => hit.file))]
    if (choices.length > 1)
      clarification = `Multiple definitions; set targetFile (e.g. ${choices.slice(0, 3).join(", ")})`
  }
  const symbolMissIntents = new Set<Intent>([
    "impact",
    "callers",
    "definitions",
    "references",
    "usages",
    "trace",
    "callees",
    "call-tree",
  ])
  if (
    !sorted.length &&
    !queue.length &&
    !clarification &&
    !suggestions.length &&
    isSymbolQuery &&
    symbolMissIntents.has(intent) &&
    (graph.length > 0 || windows.size > 0)
  ) {
    let symbolExists = false
    const similarSyms: { label: string; score: number; support: number }[] = []
    const qLower = trimmedSymbolQuery.toLowerCase()
    const qTokens = (trimmedSymbolQuery.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g) ?? [])
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 3)
    for (let i = 0; i < graph.length; i++) {
      const f = hydrateGraphFile(graph[i])
      graph[i] = f
      const support = supportingFile(f.file)
      for (const s of f.symbols) {
        if (s.name === trimmedSymbolQuery || s.name.endsWith(`.${trimmedSymbolQuery}`)) {
          symbolExists = true
          break
        }
        const tScore = typoScore(trimmedSymbolQuery, s.name)
        if (tScore > 0) {
          similarSyms.push({ label: `${s.name} (${f.file}:${s.line})`, score: tScore + 2, support })
        }
      }
      if (symbolExists) break
    }
    if (!symbolExists) {
      const candidateFiles = [...new Set([...graph.map((f) => f.file), ...windows.keys()])]
      const matchedFiles: { file: string; score: number; support: number }[] = []
      for (const file of candidateFiles) {
        const stem =
          file
            .split("/")
            .at(-1)
            ?.replace(/\.[cm]?[jt]sx?$/i, "") ?? ""
        const stemLower = stem.toLowerCase()
        if (stemLower.length < 4) continue
        let fScore = 0
        if (stemLower === qLower) fScore = 5
        else if (qLower.includes(stemLower) || stemLower.includes(qLower)) fScore = 4
        else if (qTokens.length >= 2) {
          const stemTokens = (stem.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g) ?? []).map((t) => t.toLowerCase())
          const overlap = qTokens.filter((t) => stemTokens.includes(t)).length
          if (overlap >= 2) fScore = 2 + overlap * 0.5
        }
        if (fScore > 0) matchedFiles.push({ file, score: fScore, support: supportingFile(file) })
      }
      matchedFiles.sort((a, b) => b.score - a.score || a.support - b.support || compare(a.file, b.file))
      similarSyms.sort((a, b) => b.score - a.score || a.support - b.support || compare(a.label, b.label))
      const topFiles = matchedFiles.slice(0, 2).map((m) => m.file)
      const topSyms = [...new Set(similarSyms.map((s) => s.label))].slice(0, 3)
      if (topFiles.length && topSyms.length) {
        clarification = `Symbol '${trimmedSymbolQuery}' not found; matching file: ${topFiles[0]} (try scope:'${topFiles[0]}' or intent:'dependents'); similar: ${topSyms.slice(0, 2).join(", ")}`
      } else if (topFiles.length) {
        clarification = `Symbol '${trimmedSymbolQuery}' not found; matching file: ${topFiles.join(", ")} (try scope:'${topFiles[0]}' or intent:'dependents')`
      } else if (topSyms.length) {
        clarification = `Symbol '${trimmedSymbolQuery}' not found; similar: ${topSyms.join(", ")}`
      }
    }
  }
  const pageHint = (stop: string) => {
    if (widened) return "Resume with the same query and cursor to scan up to 1 MiB per clipped file"
    if (queue.length)
      return `Resume with the same query and cursor (${queue.length} queued${graphOnly ? "; graph pending" : ""})`
    if (clarification) return clarification
    if (intent === "cycles" && !sorted.length && (stop === "partial" || stop === "no_matches"))
      return `${partial ? "Incomplete scan" : "No matching static value-import cycles"}: ${fileCount} files, ${diagnostics.value_edges ?? 0} local value edges, ${unresolved} unresolved imports. Type-only imports excluded.`
    if (stop === "output")
      return bytes < 2048
        ? "Resume with the same query and cursor; increase bytes for more rows"
        : "Resume with the same query and cursor for more rows"
    if (stop === "partial" && diagnostics.clipped_windows)
      return sampled
        ? "Remove sample and offset; try preset:'deep' for a wider scan"
        : !sorted.length && (graphOnly || intent === "impact" || intent === "dependents")
          ? "No static matches; large file(s) exceeded scan window — check dynamic registration or narrow scope"
          : "Try sample:'tail' or offset for the clipped file"
    if (stop === "partial" && diagnostics.parse_incomplete)
      return "Check syntax in the affected file; use stats:true for coverage"
    if (excludedTests > 0 && stop === "complete")
      return `${excludedTests} test site${excludedTests === 1 ? "" : "s"} excluded; set includeTests:true to include`
    if (onlyTestMatches && stop === "complete") return "Only test sites matched; set includeTests:true or check scope"
    if (stop === "no_matches" && cursorMeta.shard)
      return "No matches in this shard; check remaining shards or omit shards"
    const baseHint = nextStep(stop, intent)
    if (stop === "no_matches" && routedIntent) return `Routed to ${routedIntent}${baseHint ? `; ${baseHint}` : ""}`
    return baseHint
  }
  const bareDeclaration = bareDiscovery && sorted[0]?.kind === "decl" && sorted[0].symbol === input.query.trim()
  const singleResult =
    (intent === "definitions" || options?.defaultPeek || bareDeclaration) &&
    sorted.length === 1 &&
    !queue.length &&
    !emitted.size &&
    !partial
  const contextLines =
    format !== "default"
      ? 0
      : (cursorMeta.peek ?? (singleResult ? 3 : sorted.length > 3 || queue.length ? 0 : peekLines))
  const status = (reason: string, count: number, pending: number) =>
    reason === "complete" && !pending
      ? `STOP complete ${used}/${steps}`
      : `STOP ${reason} ${used}/${steps}${pending ? " clipped" : ""} steps results=${pending && bytes > 192 ? `${count}/${count + pending}` : count}${pending ? " bytes" : ""}${pending && !queue.length && !partial ? ` remaining=${pending}` : ""}`
  const staleLines = [...stalePaths]
    .sort(compare)
    .slice(0, 4)
    .map((p) => `STALE ${p}`)
  const staleReserve = staleLines.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0)
  const maxStopReserve = Buffer.byteLength(status("complete", sorted.length, sorted.length > 1 ? sorted.length : 0))
  const nextReserve = queue.length > 0 || sorted.length > 1 ? 31 : 0
  const minRequiredFooter = maxStopReserve + nextReserve
  const optionalReserve = (showStats ? 44 : 0) + staleReserve
  const footerReserve = Math.max(minRequiredFooter, Math.min(bytes - 64, minRequiredFooter + optionalReserve))
  let remaining = Math.max(0, bytes - footerReserve)
  let omitted = false
  const stampPage = () =>
    sessionStampStore.saveSnapshot(
      base,
      mappedFiles,
      scopePath,
      !queue.length &&
        !partial &&
        !cursorMeta.shard &&
        !semantic &&
        !rawInclude?.length &&
        !excludeList.length &&
        !exts.size,
    )
  if (persistentDirty && usePersistent) {
    await savePersistentCache(base, persistentEntries, maxAgeMs, maxCacheEntries, signal, options?.cacheDir)
    // The atomic cache rename changes the root's directory timestamp.
    if (!options?.cacheDir && negSnapshots.has(base)) negSnapshots.set(base, await snapshotPath(base, deepCheck))
  }
  const continuation = (id: string, deferred: Hit[]) =>
    saveCursor({
      ambiguity: clarification,
      gitState,
      diagnostics,
      unresolved,
      windows: queue.length && (semantic || relationships || context) ? windows : undefined,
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
        score: explain ? h.score : undefined,
        ...(explain && "conceptBoost" in h ? { conceptBoost: h.conceptBoost } : {}),
        file,
        line,
        col,
        kind,
        symbol,
        target,
        conf,
        hop,
        detail:
          context && (kind === "entry" || kind === "calls" || kind === "tests" || kind === "storage")
            ? undefined
            : (h.text.slice(2 + file.length).replace(/^:\d+\s*/, "") as string | undefined),
      }
      const rowLimit = Math.max(1960, bytes - 88)
      if (Buffer.byteLength(JSON.stringify(row)) > rowLimit) row.detail = undefined
      if (bytes >= 2048 && Buffer.byteLength(JSON.stringify(row)) > rowLimit) {
        row.file = sliceUtf8(file, 500)
        row.symbol = symbol ? sliceUtf8(symbol, 320) : undefined
        row.target = target ? sliceUtf8(target, 500) : undefined
        row.detail = "oversized row clipped"
        partial = true
      }
      if (bytes >= 2048 && Buffer.byteLength(JSON.stringify(row)) > rowLimit) {
        row.symbol = undefined
        row.target = undefined
      }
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
    for (let n = suggestions.length; n; n--) {
      append("suggestions", suggestions.slice(0, n))
      if (result.suggestions) break
    }
    if (pending.length && !rows.length) append("hint", bytes < 2048 ? "increase bytes" : "use pointer")
    else {
      const hint =
        correction && suggestions.length
          ? `Try ${correction.symbol}`
          : result.suggestions
            ? "Try a suggested symbol"
            : pageHint(stop)
      if (hint) append("hint", hint)
    }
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
        resolution: semantic ? "oxc" : "static",
        unresolved,
        diagnostics,
      })
    if (cursorMeta.shard) append("shard", true)
    if (explain)
      append("plan", {
        intent,
        root: cursorMeta.targetFile ?? (input.query.trim() || "*"),
        match: matchMode,
        tests: shouldHideTests ? "excluded" : "included",
      })
    if (explain)
      append("work", {
        permissions: getPermissions(),
        elapsedMs: Math.round(performance.now() - started),
        queued: queue.length,
      })
    if (routedIntent) append("routed", routedIntent)
    if (excludedTests) append("excludedTests", excludedTests)
    if (sorted.length > 0 && pending.length) {
      append("shown", rows.length)
      append("total", sorted.length)
    }
    if (pending.length && !queue.length && !partial) append("remaining", pending.length)
    append("traversal", { used, steps })
    if (cacheEnabled && mappedFiles.size) append("stamp", stampPage())
    return JSON.stringify(result)
  }
  const unemitted: Hit[] = []
  const selected: { hit: Hit; row: string }[] = []
  for (const hit of sorted) {
    let rowText =
      formatHit(hit, format) +
      (explain && "conceptBoost" in hit
        ? " score=" + hit.score + " concept=+" + hit.conceptBoost
        : explain && format !== "pointer"
          ? " score=" + hit.score
          : "")
    if (bytes >= 2048 && Buffer.byteLength(rowText) + 1 > bytes - footerReserve) {
      rowText = sliceUtf8(rowText, Math.max(34, bytes - footerReserve - 6)) + "..."
      partial = true
    }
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
  const displayRows =
    (input.compact ?? meta?.compact ?? (sorted.length > 3 && format === "default")) ? compactRows(rawRows) : rawRows
  const hasPrefixLine = displayRows.length === rawRows.length + 1
  const prefixLine = hasPrefixLine ? displayRows[0] : undefined
  const coordRows = hasPrefixLine ? displayRows.slice(1) : displayRows

  const computeStop = (rowCount: number) =>
    widened
      ? "partial"
      : queue.length
        ? "steps"
        : partial
          ? "partial"
          : omitted
            ? "output"
            : rowCount
              ? "complete"
              : "no_matches"
  let stop = computeStop(coordRows.length)
  let stopLine = status(stop, selected.length, unemitted.length)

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
  for (const { symbol, file, line } of suggestions) {
    const hint = `HINT Try ${symbol} ${file}:${line}`
    if (postReserve + Buffer.byteLength(hint) <= bytes) {
      footerExtras.push(hint)
      postReserve += Buffer.byteLength(hint) + 1
    }
  }
  if (explain) {
    const planLine = `PLAN intent=${intent} root=${cursorMeta.targetFile ?? (input.query.trim() || "*")} match=${matchMode} tests=${shouldHideTests ? "excluded" : "included"}`
    if (postReserve + Buffer.byteLength(planLine, "utf8") + 1 <= bytes) {
      footerExtras.push(planLine)
      postReserve += Buffer.byteLength(planLine, "utf8") + 1
    }
  }
  if (showStats && (partial || explain)) {
    const line = `COVERAGE unresolved=${unresolved} queued=${queue.length} checks=${getPermissions()} ${Object.entries(
      diagnostics,
    )
      .map(([k, v]) => `${k}=${v}`)
      .join(" ")}`.trim()
    if (postReserve + Buffer.byteLength(line) + 1 <= bytes) {
      footerExtras.push(line)
      postReserve += Buffer.byteLength(line) + 1
    }
  }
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
  let nextCursorId: string | undefined
  let nextLine: string | undefined
  if (queue.length || unemitted.length) {
    nextCursorId = makeCursorId()
    const nextParts = [`NEXT cursor=${nextCursorId}`]
    if (scopePath) nextParts.push(`scope=${scopePath}`)
    nextLine = postReserve + Buffer.byteLength(nextParts.join(" ")) + 1 <= bytes ? nextParts.join(" ") : nextParts[0]
    const c = Buffer.byteLength(nextLine, "utf8") + 1
    while (postReserve + c > bytes && footerExtras.length) postReserve -= Buffer.byteLength(footerExtras.pop()!) + 1
    while (postReserve + c > bytes && fittedStale.length) postReserve -= Buffer.byteLength(fittedStale.pop()!) + 1
    footerExtras.push(nextLine)
    postReserve += c
  }
  if (cacheEnabled && mappedFiles.size > 0) {
    const stampId = stampPage()
    const stampLine = `STAMP ${stampId}`
    const c = Buffer.byteLength(stampLine, "utf8") + 1
    if (postReserve + c <= bytes) {
      footerExtras.push(stampLine)
      postReserve += c
    }
  }

  const bodyLines: string[] = []
  if (prefixLine) bodyLines.push(prefixLine)
  let peekRemaining = contextLines > 0 ? Math.max(0, bytes - (postReserve - 1)) : 0
  let peekStopped = false
  for (let i = 0; i < coordRows.length; i++) {
    bodyLines.push(coordRows[i])
    if (peekStopped || contextLines <= 0 || peekRemaining <= 0) continue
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
    const hitGraph = graph.find((f) => f.file === hit.file)
    const snippets = contextSnippet(
      srcLines,
      hit.line - baseLine,
      contextLines,
      baseLine,
      hit,
      hitGraph ? hydrateGraphFile(hitGraph) : undefined,
    )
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
  const hint = pageHint(stop)
  if (hint && !footerExtras.some((line) => line.startsWith("HINT "))) emitFooterFit(lines, `HINT ${hint}`, bytes)
  if (Buffer.byteLength(lines.join("\n"), "utf8") > bytes) {
    while (lines.length > 1 && Buffer.byteLength(lines.join("\n"), "utf8") > bytes) {
      const snipIdx = lines.findIndex((l) => l.startsWith("  "))
      if (snipIdx >= 0) {
        lines.splice(snipIdx, 1)
        continue
      }
      let droppedOptional = false
      for (let i = footerExtras.length - 1; i >= 0; i--) {
        if (footerExtras[i] === nextLine) continue
        const dropped = footerExtras.splice(i, 1)[0]
        const dIdx = lines.lastIndexOf(dropped)
        if (dIdx >= 0) lines.splice(dIdx, 1)
        droppedOptional = true
        break
      }
      if (droppedOptional) continue
      const hintIdx = lines.findIndex((l) => l.startsWith("HINT "))
      if (hintIdx >= 0) {
        lines.splice(hintIdx, 1)
        continue
      }
      if (fittedStale.length > 0) {
        const dropped = fittedStale.pop()!
        const dIdx = lines.lastIndexOf(dropped)
        if (dIdx >= 0) lines.splice(dIdx, 1)
        continue
      }
      const stopIdx = lines.indexOf(stopLine)
      if (stopIdx > 0 && selected.length > 0) {
        lines.splice(stopIdx - 1, 1)
        const popped = selected.pop()!
        emitted.delete(identity(popped.hit))
        unemitted.unshift(popped.hit)
        omitted = true
        if (selected.length === 0 && prefixLine && lines[0] === prefixLine) {
          lines.shift()
        }
        const updatedStop = computeStop(selected.length)
        const updatedStopLine = status(updatedStop, selected.length, unemitted.length)
        const sIdx = lines.indexOf(stopLine)
        if (sIdx >= 0) {
          lines[sIdx] = updatedStopLine
          stop = updatedStop
          stopLine = updatedStopLine
        }
        if (!nextCursorId) {
          nextCursorId = makeCursorId()
          nextLine = `NEXT cursor=${nextCursorId}`
          const curStopIdx = lines.indexOf(stopLine)
          lines.splice(curStopIdx + 1, 0, nextLine)
          footerExtras.push(nextLine)
        }
        continue
      }
      if (nextLine && nextLine.includes(" scope=")) {
        const shortNext = `NEXT cursor=${nextCursorId}`
        const nIdx = lines.indexOf(nextLine)
        if (nIdx >= 0) lines[nIdx] = shortNext
        const fIdx = footerExtras.indexOf(nextLine)
        if (fIdx >= 0) footerExtras[fIdx] = shortNext
        nextLine = shortNext
        continue
      }
      break
    }
  }
  if (nextCursorId && (queue.length || unemitted.length)) {
    continuation(nextCursorId, unemitted)
  }

  if (stop === "no_matches" && !suggestions.length && allowNegative && !resumed && negSnapshots.size <= 128) {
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

const ignoreRuleCache = new Map<string, { mtimeMs: number; size: number; ctimeMs: number; rules: IgnoreRule[] }>()

// Share immutable, unresolved graph records between queries. Rebuild the file
// list and import targets each time so additions, aliases and permissions apply.
const graphs = new Map<string, Map<string, GraphFile>>()
function hasWarmGraph(base: string, session: string | undefined): boolean {
  return (graphs.get(JSON.stringify([base, session]))?.size ?? 0) > 0
}
function graphSnapshot(base: string, session: string | undefined) {
  const id = JSON.stringify([base, session])
  const prior = graphs.get(id)
  const next = new Map<string, GraphFile>()
  const cost = (file: GraphFile) => file.symbols.length + file.calls.length + file.imports.length + 1
  let facts = 0
  return {
    get: (key: string) => next.get(key) ?? prior?.get(key),
    set(key: string, file: GraphFile) {
      const c = cost(file)
      if (next.has(key) || (facts + c <= 50000 && next.size < 8192)) {
        if (!next.has(key)) facts += c
        next.set(key, file)
      }
    },
    publish(merge = false) {
      const target = merge && prior ? new Map(prior) : new Map<string, GraphFile>()
      let total = 0
      if (merge && prior) {
        for (const f of target.values()) total += cost(f)
      }
      for (const [k, f] of next) {
        if (target.has(k)) {
          total -= cost(target.get(k)!)
          target.delete(k)
        }
        const c = cost(f)
        target.set(k, f)
        total += c
        while ((total > 50000 || target.size > 8192) && target.size > 1) {
          const oldest = target.keys().next().value!
          total -= cost(target.get(oldest)!)
          target.delete(oldest)
        }
      }
      graphs.delete(id)
      graphs.set(id, target)
      while (graphs.size > 4) graphs.delete(graphs.keys().next().value!)
    },
  }
}

async function dirEligibleSignature(
  absDir: string,
  relDir: string,
  opts: {
    intent: Intent
    eligible: (path: string, dir: boolean) => boolean
    layout: boolean
    semantic: boolean
    context: boolean
    relationships: boolean
  },
): Promise<string | undefined> {
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return undefined
  const kept: [string, boolean][] = []
  for (const child of entries) {
    if (child.name === ".gitignore" || child.name === ".cartoignore") continue
    if (
      (!safe(child.name) &&
        !(opts.intent === "config" && (CONFIG_FILE.test(child.name) || /^\.env(?:\.[\w-]+)?$/i.test(child.name)))) ||
      child.isSymbolicLink()
    )
      continue
    const directory = child.isDirectory()
    const file = child.isFile()
    const path = normalizePosix(relDir ? `${relDir}/${child.name}` : child.name)
    if (!opts.eligible(path, directory)) continue
    if (!directory) {
      const isMeta =
        file &&
        ((opts.intent === "config" &&
          (CONFIG_FILE.test(child.name) ||
            /^\.env(?:\.[\w-]+)?$/i.test(child.name) ||
            /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path))) ||
          (opts.intent === "architecture" && WORKSPACE_FILE.test(child.name)) ||
          (manifest.test(child.name) && (opts.layout || opts.intent === "architecture" || opts.intent === "config")))
      if (!isMeta) {
        if (opts.intent === "config") continue
        const schema = (opts.context || opts.relationships) && opts.intent !== "routes" && path.endsWith(".prisma")
        if (!file || (!source.test(path) && !schema) || /\.(min|generated)\./i.test(path)) continue
        if (opts.semantic && !isTypeScriptLike(path) && !/\.(?:vue|svelte)$/i.test(path)) continue
      }
    }
    kept.push([child.name, directory])
  }
  kept.sort(([a], [b]) => compare(a, b))
  return kept.map(([n, d]) => (d ? `${n}/` : n)).join("\0")
}

function traversalPriority(query: string, targets: (string | undefined)[], intent: Intent) {
  const subject = query.trim().slice(0, 200).replaceAll("\\", "/")
  const paths = targets.filter((v): v is string => !!v).map((v) => v.replaceAll("\\", "/"))
  if (subject.includes("/") || source.test(subject)) paths.push(subject)
  const tokens = (s: string): string[] =>
    s
      .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  const words = tokens(subject.slice(subject.lastIndexOf("/") + 1).replace(source, ""))
  const key = words.join("")
  const parts = new Set(words.filter((word) => word.length >= 3))
  return (path: string, directory: boolean) => {
    if (paths.some((p) => p === path || (directory && p.startsWith(path + "/")))) return 6
    if (!key) return 0
    const name = path.slice(path.lastIndexOf("/") + 1)
    const stem = tokens(directory ? name : name.replace(source, ""))
    const whole = stem.join("")
    const rank = whole === key ? 5 : stem.includes(key) || parts.has(whole) ? 4 : stem.some((s) => parts.has(s)) ? 3 : 0
    if (rank && intent !== "test" && intent !== "tests" && supportingFile(path)) return 1
    return rank
  }
}

// Match one substitution, insertion, deletion or transposition. The existing
// subsequence scorer handles abbreviations; neither path produces an exact hit.
function typoScore(term: string, name: string) {
  if (term.length < 4 || term.length > 200 || name.length > 202) return 0
  const candidate = name.toLowerCase()
  if (Math.abs(candidate.length - term.length) > 1) return 0
  let i = 0
  while (i < term.length && term[i] === candidate[i]) i++
  if (term.length !== candidate.length) {
    const [short, long] = term.length < candidate.length ? [term, candidate] : [candidate, term]
    return short.slice(i) === long.slice(i + 1) ? 6 : 0
  }
  if (term.slice(i + 1) === candidate.slice(i + 1)) return 6
  return term[i] === candidate[i + 1] && term[i + 1] === candidate[i] && term.slice(i + 2) === candidate.slice(i + 2)
    ? 6
    : 0
}

function contextSnippet(lines: string[], anchor: number, count: number, base: number, hit: Hit, graph?: GraphFile) {
  const index = anchor - 1
  if (index < 0 || index >= lines.length) return []
  const chosen = new Set([index])
  const useful = (i: number) => i >= 0 && i < lines.length && !/^\s*(?:$|\/\/|\/\*|\*|#|[{};,]+\s*$)/.test(lines[i])
  const add = (i: number) => {
    if (chosen.size < count && useful(i)) chosen.add(i)
  }
  if (count > 1) {
    const declaration = hit.kind === "definition" || hit.kind === "decl"
    let owner: number | undefined
    let end = Math.min(index + 12, lines.length - 1)
    for (const s of graph?.symbols ?? []) {
      if (s.line > anchor || !s.end || s.end < anchor || (owner !== undefined && s.line - 1 <= owner)) continue
      owner = s.line - 1
      end = Math.min(index + 12, s.end - 1)
    }
    if (!declaration && owner !== undefined) add(owner)
    // Prefer the signature and a return/throw over unrelated preceding code.
    if (declaration || /[(,=]\s*$/.test(lines[index])) {
      for (let i = index + 1; i <= end && chosen.size < count; i++) {
        if (owner === undefined && /^\S/.test(lines[i]) && !lines[i].startsWith(")")) break
        if (/[(,=]\s*$/.test(lines[i - 1]) || /^\s*(return\b|throw\b|\))/.test(lines[i])) add(i)
      }
    }
    const start = declaration ? index : (owner ?? Math.max(0, index - count))
    for (let d = 1; d <= count && chosen.size < count; d++) {
      if (index - d >= start) add(index - d)
      if (index + d <= end && (!declaration || owner !== undefined || /^\s/.test(lines[index + d]))) add(index + d)
    }
  }
  // Pass only selected lines through the native sanitizer. Coordinates refer
  // to the original source, including in tail and byte-offset windows.
  return [...chosen].sort((a, b) => a - b).flatMap((i) => buildPeekLines([lines[i]], 1, 1, base + i))
}

function definitionPrefix(term: string, name: string) {
  const lower = name.toLowerCase()
  if (lower.startsWith(term)) return 4
  if (!lower.includes(term)) return 0
  // lowerCamel, PascalCase, HTTPServer and snake_case word starts.
  for (const boundary of name.matchAll(/(?<=[_$])|(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu)) {
    if (lower.startsWith(term, boundary.index)) return 2
  }
  return scoreTerm(term, name, "prefix")
}

function supportingFile(file: string) {
  return Number(TEST_FILE.test(file) || /(?:^|[/.])bench(?:mark)?s?(?:[/.]|$)/i.test(file))
}

function diversify(hits: Hit[], single: boolean, limit: number) {
  if (single || hits.length <= 1) return hits
  const order = native.diversifyIndices(
    hits.map((h) => h.file),
    single,
    limit,
  )
  return order.map((i) => hits[i])
}

function extractComponentScripts(content: string, template?: "vue" | "svelte"): string | undefined {
  const lower = content.replace(/[A-Z]/g, (c) => c.toLowerCase())
  const blocks: { start: number; end: number }[] = []
  let i = 0
  while (i < content.length) {
    const lt = content.indexOf("<", i)
    if (lt < 0) break
    if (lower.startsWith("<!--", lt)) {
      const commentEnd = content.indexOf("-->", lt + 4)
      i = commentEnd < 0 ? content.length : commentEnd + 3
      continue
    }
    if (lower.startsWith("<script", lt)) {
      const after = content[lt + 7]
      if (!after || /[\s>/]/.test(after)) {
        let j = lt + 7
        let quote: string | undefined
        let openEnd = -1
        while (j < content.length) {
          const ch = content[j]
          if (quote) {
            if (ch === quote) quote = undefined
          } else if (ch === '"' || ch === "'") {
            quote = ch
          } else if (ch === ">") {
            openEnd = j
            break
          }
          j++
        }
        if (openEnd < 0) break
        const selfClosing = content
          .slice(lt + 7, openEnd)
          .trimEnd()
          .endsWith("/")
        if (selfClosing) {
          i = openEnd + 1
          continue
        }
        const bodyStart = openEnd + 1
        let closeIdx = bodyStart
        let bodyEnd = -1
        let closeEnd = -1
        while (closeIdx < content.length) {
          const found = lower.indexOf("</script", closeIdx)
          if (found < 0) break
          const ch = content[found + 8]
          if (!ch || /[\s>]/.test(ch)) {
            const gt = content.indexOf(">", found + 8)
            if (gt >= 0) {
              bodyEnd = found
              closeEnd = gt + 1
              break
            }
          }
          closeIdx = found + 8
        }
        if (bodyEnd < 0) break
        blocks.push({ start: bodyStart, end: bodyEnd })
        i = closeEnd
        continue
      }
    }
    i = lt + 1
  }
  if (!blocks.length) return undefined
  let last = 0
  let masked = ""
  for (const block of blocks) {
    masked += content.slice(last, block.start).replace(/[^\n\r]/g, " ") + content.slice(block.start, block.end) + ";"
    last = block.end + 1
  }
  return template ? projectTemplate(content, masked, blocks, template) : masked
}
