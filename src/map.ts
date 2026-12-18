import { lstat, open, opendir, realpath } from "node:fs/promises"
import { join } from "node:path"
import {
  compactRows,
  makeCursorId,
  PRESETS,
  saveCursor,
  takeCursor,
  type BudgetPreset,
} from "./budget"
import {
  compileGlob,
  isIgnoredByRules,
  matchesGlobs,
  normalizePosix,
  parseIgnoreLine,
  type IgnoreRule,
} from "./glob"
import {
  loadCartoConfig,
  sessionFileCache,
} from "./config"
import {
  CONFIG_FILE,
  detectFrameworkHits,
  WORKSPACE_FILE,
} from "./frameworks"
import {
  ERROR_ORIGIN,
  getChangedFiles,
  parseStackTrace,
  TEST_FILE,
} from "./git"
import {
  isCompanionFile,
  loadTsPaths,
  resolveModule,
  type TsPaths,
} from "./resolve"
import {
  extractImports,
  matchDecl,
  scoreTerm,
  stripCommentsAndStrings,
  type MatchMode,
} from "./scan"

export type Intent =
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
}

type Candidate = { path: string; directory: boolean; score: number }
type Hit = { file: string; text: string; score: number }
type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const ignored = /^(node_modules|vendor|dist|build|coverage|target|__pycache__|out|generated)$/i
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|hpp|cs|swift)$/i
const manifest = /^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|tsconfig\.json|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json)$/i
const entry = /(?:^|\/)(?:index|main|mod|app|server|bootstrap|cli|__main__)\./i
const control = /^(?:if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield)$/
const safe = (name: string) => /^[\p{L}\p{N}_@()\[\]+-][\p{L}\p{N}_.@()\[\]+ -]{0,119}$/u.test(name) && !ignored.test(name)
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const limit = (n: number | undefined, min: number, max: number, fallback: number) =>
  n !== undefined && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback

export async function map(root: string, input: Query, authorize: Authorize, signal: AbortSignal) {
  const base = await realpath(root)
  const config = await loadCartoConfig(base, authorize, signal)
  if (config.cache?.maxEntries) sessionFileCache.configure(config.cache.maxEntries)
  const useCache = config.cache?.enabled === true
  const preset = PRESETS[input.preset ?? config.preset ?? "normal"] ?? PRESETS.normal
  const steps = limit(input.steps, 1, 64, preset.steps)
  const bytes = limit(input.bytes, 128, 2048, preset.bytes)
  const maxRows = preset.rows
  const zoom = input.zoom ?? 1
  const matchMode: MatchMode = input.match ?? "auto"
  const showSignatures = Boolean(input.signatures)
  const kinds = new Set((input.kind ?? []).map(k => k.trim().toLowerCase()).filter(Boolean))
  const includeGlobs = (input.include ?? []).slice(0, 12).map(compileGlob).filter((g): g is NonNullable<typeof g> => Boolean(g))
  const excludeGlobs = [...(config.exclude ?? []), ...(input.exclude ?? [])]
    .slice(0, 24).map(compileGlob).filter((g): g is NonNullable<typeof g> => Boolean(g))
  const preferredDirs = new Set((config.preferredDirs ?? []).map(d => d.replace(/\/+$/, "")))
  const customEntries = new Set((config.entryPoints ?? []).map(e => e.toLowerCase()))

  if ((input.scope?.length ?? 0) > 512) return "STOP invalid_scope"
  // Reject absolute Windows/POSIX paths before normalizing relative separators
  if (input.scope && (/^[a-zA-Z]:/.test(input.scope) || input.scope.startsWith("/") || input.scope.startsWith("\\"))) {
    return "STOP invalid_scope"
  }
  const normalizedScope = input.scope ? normalizePosix(input.scope).replace(/\/+$/, "") : ""
  const parts = normalizedScope ? normalizedScope.split("/") : []
  if (parts.length > 8 || !parts.every(safe)) return "STOP invalid_scope"

  const exts = new Set(
    (input.ext?.length ? input.ext : (config.languages ?? []))
      .map(e => e.trim().replace(/^\./, "").toLowerCase())
      .filter(e => /^[a-z0-9]{1,12}$/.test(e)),
  )
  const terms = [...new Set(input.query.slice(0, 200).toLowerCase().match(/[\p{L}\p{N}_]+/gu))]
    .filter(term => !/^(how|what|where|does|the|is|a|an|in|to|find|work|and|for|of|are|which)$/.test(term)).slice(0, 8)
  const matchScore = (text: string) => {
    if (!terms.length) return 0
    let total = 0
    for (const term of terms) total += scoreTerm(term, text, matchMode)
    return total
  }
  const matches = (text: string) => matchScore(text) > 0
  const intent: Intent = input.intent ?? "understand"
  const isRelIntent = intent === "dependencies" || intent === "dependents" || intent === "related" || intent === "exports" || intent === "impact"
  const focus = {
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
  const exportedOnly = Boolean(input.exported) || intent === "exports"
  const isEntryPath = (path: string) => {
    if (entry.test(path)) return true
    if (!customEntries.size) return false
    const slash = path.lastIndexOf("/")
    const baseName = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase()
    return customEntries.has(baseName)
  }
  const score = (path: string) => matchScore(path) * 4 + (focus.test(path) ? 8 : 0) +
    (isEntryPath(path) ? 4 : 0) + (/^(src|lib|packages|app|cmd)$/.test(path) || preferredDirs.has(path) ? 10 : 0) - path.split("/").length
  const scopePath = parts.join("/")
  const hits: Hit[] = []
  const ignoreRules: IgnoreRule[] = []
  let used = 0
  let partial = false
  let singleFile = false
  const loadIgnore = async (dir: string, prefix: string, fileName = ".gitignore") => {
    const file = join(dir, fileName)
    const stat = await lstat(file).catch(() => undefined)
    if (!stat?.isFile() || stat.isSymbolicLink()) return
    await authorize("read", file)
    try {
      if (await realpath(file) !== file) return
      const handle = await open(file, "r")
      const buffer = Buffer.alloc(8193)
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      if (buffer.subarray(0, Math.min(bytesRead, 8192)).includes(0)) return
      for (const raw of buffer.toString("utf8", 0, Math.min(bytesRead, 8192)).split("\n")) {
        const rule = parseIgnoreLine(raw, prefix)
        if (rule) ignoreRules.push(rule)
      }
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }
  let scope = base
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted()
    scope = join(scope, part)
    await authorize("glob", scope)
    const stat = await lstat(scope).catch(() => undefined)
    if (!stat || stat.isSymbolicLink()) return "STOP invalid_scope"
    if (!stat.isDirectory()) {
      if (i !== parts.length - 1 || !stat.isFile()) return "STOP invalid_scope"
      singleFile = true
    }
  }
  if (!singleFile && parts.length > 0) {
    await loadIgnore(base, "", ".gitignore")
    await loadIgnore(base, "", ".cartoignore")
  }
  const tsPaths: TsPaths | undefined = (zoom === 2 || isRelIntent) ? await loadTsPaths(base, authorize, signal) : undefined
  const targetFile = singleFile ? scopePath : undefined
  const changedFiles = (intent === "changes" || intent === "impact" || intent === "debug")
    ? await getChangedFiles(base, signal)
    : new Set<string>()
  const stackFrames = intent === "error" || intent === "debug" ? parseStackTrace(input.query) : []
  for (const frame of stackFrames) {
    hits.push({ file: frame.file, text: `H ${frame.file}:${frame.line} stack frame`, score: 90 })
  }
  const resumed = takeCursor(input.cursor)
  const visited = resumed?.visited ?? new Set<string>()
  const emitted = resumed?.emitted ?? new Set<string>()
  let dirCount = resumed?.dirs ?? 0
  let fileCount = resumed?.files ?? 0
  const queue: Candidate[] = resumed ? [...resumed.queue] : [{ path: scopePath, directory: !singleFile, score: 0 }]
  if (resumed) hits.push(...resumed.deferred)

  while (queue.length && used < steps) {
    signal.throwIfAborted()
    queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
    const item = queue.shift()!
    if (visited.has(item.path)) continue
    visited.add(item.path)
    used++
    const full = join(base, item.path)
    await authorize(item.directory ? "glob" : "read", full)
    try {
      if (await realpath(full) !== full) {
        partial = true
        continue
      }
      if (item.directory) {
        dirCount++
        let count = 0
        const children: { name: string; directory: boolean; file: boolean }[] = []
        let hasIgnore = false
        let hasCartoIgnore = false
        for await (const child of await opendir(full)) {
          signal.throwIfAborted()
          if (++count > 256) {
            partial = true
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
          if (!safe(child.name) || child.isSymbolicLink()) continue
          children.push({ name: child.name, directory: child.isDirectory(), file: child.isFile() })
        }
        if (hasIgnore) await loadIgnore(full, item.path, ".gitignore")
        if (hasCartoIgnore) await loadIgnore(full, item.path, ".cartoignore")
        for (const child of children) {
          const path = normalizePosix(item.path ? `${item.path}/${child.name}` : child.name)
          const directory = child.directory
          if (isIgnoredByRules(ignoreRules, path, directory)) continue
          if (excludeGlobs.length && matchesGlobs(excludeGlobs, path, directory)) continue
          const isConfig = !directory && child.file && CONFIG_FILE.test(child.name)
          const isWorkspace = !directory && child.file && WORKSPACE_FILE.test(child.name)
          if (intent === "config" && isConfig) {
            hits.push({ file: path, text: `D ${path}:1 config`, score: score(path) + 32 })
            continue
          }
          if (intent === "architecture" && isWorkspace) {
            hits.push({ file: path, text: `D ${path}:1 workspace`, score: score(path) + 40 })
            continue
          }
          const isManifest = !directory && child.file && manifest.test(child.name)
          if (isManifest) {
            if (zoom === 0 || intent === "architecture" || intent === "config") {
              hits.push({ file: path, text: `D ${path}:1 manifest`, score: score(path) + (intent === "architecture" ? 28 : 2) })
            }
            continue
          }
          if (!directory && (!child.file || !source.test(path) || /\.(min|generated)\./i.test(path))) continue
          if (!directory && includeGlobs.length && !matchesGlobs(includeGlobs, path, false)) continue
          if (!directory && exts.size > 0) {
            const dot = child.name.lastIndexOf(".")
            const ext = dot >= 0 ? child.name.slice(dot + 1).toLowerCase() : ""
            if (!exts.has(ext)) continue
          }
          const changedBoost = changedFiles.has(path) ? 20 : 0
          const priority = score(path) + changedBoost
          if (intent === "changes" && !directory && changedFiles.has(path)) {
            hits.push({ file: path, text: `D ${path}:1 changed`, score: priority + 45 })
          } else if (intent === "related" && !directory && targetFile && isCompanionFile(targetFile, path)) {
            hits.push({ file: path, text: `R ${path}:1 companion ${targetFile}`, score: priority + 40 })
          } else if (intent === "related" && !directory && !targetFile && terms.length && matches(path)) {
            hits.push({ file: path, text: `D ${path}:1 related candidate`, score: priority + 20 })
          } else if (zoom === 0 || (!directory && !isRelIntent && !kinds.size && !exportedOnly && (matches(path) || (!terms.length && (entry.test(path) || focus.test(path)))))) {
            const role = directory ? "/ directory" : entry.test(path) ? ":1 entry candidate" : ":1 source"
            hits.push({ file: path, text: `${directory || !entry.test(path) ? "D" : "H"} ${path}${role}`, score: priority })
          }
          if (directory || zoom > 0 || isRelIntent) queue.push({ path, directory, score: priority })
        }
        if (queue.length > 512) {
          queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
          queue.length = 512
          partial = true
        }
        continue
      }
      fileCount++
      let content = ""
      let isTruncated = false
      let isBinary = false
      const reqOffset = input.offset !== undefined && Number.isInteger(input.offset) && input.offset > 0 ? input.offset : 0
      const canCache = useCache && reqOffset === 0 && input.sample !== "tail"
      const statInfo = canCache ? await lstat(full).catch(() => undefined) : undefined
      const cached = canCache && statInfo ? sessionFileCache.get(full, statInfo.mtimeMs, statInfo.size) : undefined
      if (cached) {
        content = cached.content
        isTruncated = cached.truncated
        isBinary = cached.binary
      } else {
        const handle = await open(full, "r")
        const buffer = Buffer.alloc(32769)
        try {
          const fstat = await handle.stat()
          const fileSize = fstat.size
          const clampedOffset = Math.min(reqOffset, Math.max(0, fileSize))
          const readPos = input.sample === "tail" && fileSize > 32768
            ? fileSize - 32768
            : clampedOffset
          const res = await handle.read(buffer, 0, 32769, readPos)
          const bytesRead = res.bytesRead
          isTruncated = fileSize > readPos + 32768 || (readPos > 0 && input.sample !== "tail")
          isBinary = buffer.subarray(0, Math.min(bytesRead, 32768)).includes(0)
          content = isBinary ? "" : buffer.toString("utf8", 0, Math.min(bytesRead, 32768))
          if (canCache) {
            sessionFileCache.set(full, { mtimeMs: fstat.mtimeMs, size: fstat.size, content, truncated: isTruncated, binary: isBinary })
          }
        } finally {
          await handle.close()
        }
      }
      if (isTruncated) {
        partial = true
        hits.push({ file: item.path, text: `H ${item.path}:1 truncated >32KB`, score: item.score - 20 })
      }
      if (isBinary) continue
      const rawLines = content.split("\n")
      const strippedLines = stripCommentsAndStrings(content, item.path)
      const declLines = new Set<number>()

      if (intent === "routes" || intent === "architecture") {
        for (const fh of detectFrameworkHits(item.path, rawLines, intent)) {
          if (!terms.length || matches(fh.label) || matches(item.path)) {
            hits.push({
              file: item.path,
              text: `H ${item.path}:${fh.line} ${fh.label}`,
              score: item.score + fh.scoreBoost + matchScore(fh.label) * 6,
            })
          }
        }
      }

      for (let i = 0; i < rawLines.length; i++) {
        const raw = rawLines[i]
        const line = raw.trim().slice(0, 512)
        if (!line || /^(\/\/|\/\*|\*|#)/.test(line)) continue
        const nextLine = rawLines[i + 1]?.trim().slice(0, 200)
        const nextLines = rawLines.slice(i + 1, i + 4).map(l => l.trim().slice(0, 200))
        const decl = matchDecl(raw, line, nextLine, item.path, nextLines)
        if (!decl) continue
        declLines.add(i)
        if (exportedOnly && !decl.exported) continue
        if (kinds.size && !kinds.has(decl.kind.toLowerCase())) continue
        const weight = item.score + (focus.test(line) ? 6 : 0)
        const topLevel = raw === raw.trimStart() && (!/^(const|let|var)$/.test(decl.kind) || decl.exported)
        const nameScore = matchScore(decl.name)
        const exactBonus = terms.includes(decl.name.toLowerCase()) ? 24 : 0
        if (nameScore > 0 || (topLevel && (matches(item.path) || (!terms.length && entry.test(item.path)))) || (!terms.length && decl.name === "main")) {
          const detail = showSignatures && decl.signature ? ` — ${decl.signature}` : ""
          hits.push({
            file: item.path,
            text: `H ${item.path}:${i + 1} ${decl.kind} ${decl.name}${detail}`,
            score: weight + 10 + nameScore * 16 + exactBonus,
          })
        }
      }

      if (zoom === 2 || isRelIntent || intent === "error") {
        const imports = extractImports(rawLines, item.path)
        const importLines = new Set(imports.map(imp => imp.line - 1))
        for (const imp of imports) {
          const resolved = await resolveModule(base, item.path, imp.specifier, tsPaths, signal)
          const relLabel = imp.reexport ? "re-exports" : "imports"
          if (intent === "dependencies") {
            if (!terms.length || matches(item.path) || matches(imp.specifier) || (resolved ? matches(resolved) : false)) {
              const target = resolved ?? imp.specifier
              const conf = resolved ? "R" : "H"
              const q = resolved ? "" : "?"
              hits.push({
                file: item.path,
                text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
                score: item.score + (resolved ? 36 : 16) + matchScore(target) * 8,
              })
            }
            continue
          }
          if (intent === "dependents") {
            const hitsTarget = (targetFile && resolved === targetFile) ||
              (terms.length > 0 && (matches(imp.specifier) || (resolved ? matches(resolved) : false) || (imp.aliases?.some(matches) ?? false)))
            if (hitsTarget) {
              const target = resolved ?? imp.specifier
              const conf = resolved ? "R" : "H"
              const q = resolved ? "" : "?"
              hits.push({
                file: item.path,
                text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
                score: item.score + (resolved ? 40 : 20) + matchScore(target) * 8,
              })
            }
            continue
          }
          if (intent === "exports") {
            if (imp.reexport) {
              const target = resolved ?? imp.specifier
              const conf = resolved ? "R" : "H"
              const q = resolved ? "" : "?"
              hits.push({
                file: item.path,
                text: `${conf} ${item.path}:${imp.line} re-exports${q} ${target}`,
                score: item.score + (resolved ? 32 : 18) + matchScore(target) * 8,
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
              })
            }
            continue
          }
          if (intent === "impact") {
            const hitsTarget = (targetFile && resolved === targetFile) ||
              (terms.length > 0 && (matches(imp.specifier) || (resolved ? matches(resolved) : false) || (imp.aliases?.some(matches) ?? false)))
            if (hitsTarget) {
              const target = resolved ?? imp.specifier
              const conf = resolved ? "R" : "H"
              const q = resolved ? "" : "?"
              const isTest = TEST_FILE.test(item.path)
              hits.push({
                file: item.path,
                text: `${isTest ? "H" : conf} ${item.path}:${imp.line} ${isTest ? "tests?" : relLabel + q} ${target}`,
                score: item.score + (isTest ? 34 : resolved ? 40 : 20) + matchScore(target) * 8,
              })
            }
            continue
          }
          if (!kinds.size && !exportedOnly && (!terms.length || matches(imp.specifier) || (imp.aliases?.some(matches) ?? false) || matches(rawLines[imp.line - 1] ?? ""))) {
            const target = resolved ?? imp.specifier
            const conf = resolved ? "R" : "H"
            const q = resolved ? "" : "?"
            hits.push({
              file: item.path,
              text: `${conf} ${item.path}:${imp.line} ${relLabel}${q} ${target}`,
              score: item.score + (resolved ? 22 : 12) + matchScore(imp.specifier) * 8,
            })
          }
        }
        if ((zoom === 2 && !isRelIntent && !kinds.size && !exportedOnly) || intent === "impact" || intent === "error") {
          for (let i = 0; i < strippedLines.length; i++) {
            if (declLines.has(i) || importLines.has(i)) continue
            const rawLine = rawLines[i].trim().slice(0, 512)
            if (intent === "error" && ERROR_ORIGIN.test(rawLine) && (!terms.length || matches(rawLine))) {
              hits.push({
                file: item.path,
                text: `H ${item.path}:${i + 1} error origin`,
                score: item.score + 36 + matchScore(rawLine) * 8,
              })
              continue
            }
            const line = strippedLines[i].trim().slice(0, 512)
            if (!line) continue
            const weight = item.score + (focus.test(line) ? 6 : 0)
            const seen = new Set<string>()
            for (const call of line.matchAll(/\b([a-zA-Z_$][\w$]{0,63})\s*\(/g)) {
              const fn = call[1]
              if (seen.size >= 4 || seen.has(fn) || control.test(fn)) continue
              const fnScore = matchScore(fn)
              if (fnScore <= 0) continue
              seen.add(fn)
              const member = line[call.index! - 1] === "."
              const exactBonus = terms.includes(fn.toLowerCase()) ? 12 : 0
              const isTest = intent === "impact" && TEST_FILE.test(item.path)
              hits.push({
                file: item.path,
                text: `H ${item.path}:${i + 1} ${isTest ? "tests?" : "calls?"} ${fn}`,
                score: weight + (member ? 12 : 24) + fnScore * 4 + exactBonus,
              })
            }
          }
        }
      }
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }
  signal.throwIfAborted()
  const rawRows: string[] = []
  const footerReserve = input.stats ? 96 : 56
  let remaining = Math.max(40, bytes - footerReserve)
  let omitted = false
  const sorted = hits
    .filter(h => !emitted.has(h.text))
    .sort((a, b) => b.score - a.score || compare(a.text, b.text))
  const perFile = new Map<string, number>()
  const perDir = new Map<string, number>()
  const deferred: Hit[] = []
  const unemitted: Hit[] = []
  const maxPerFile = singleFile ? Infinity : 3
  const maxPerDir = singleFile ? Infinity : Math.max(4, Math.ceil(maxRows / 2))
  for (const hit of sorted) {
    const count = perFile.get(hit.file) ?? 0
    const dir = hit.file.includes("/") ? hit.file.slice(0, hit.file.indexOf("/")) : ""
    const dcount = perDir.get(dir) ?? 0
    if (count >= maxPerFile || dcount >= maxPerDir) {
      deferred.push(hit)
      continue
    }
    const cost = Buffer.byteLength(hit.text) + 1
    if (cost > remaining || rawRows.length >= maxRows) {
      omitted = true
      unemitted.push(hit)
      continue
    }
    perFile.set(hit.file, count + 1)
    perDir.set(dir, dcount + 1)
    emitted.add(hit.text)
    rawRows.push(hit.text)
    remaining -= cost
  }
  for (const hit of deferred) {
    const cost = Buffer.byteLength(hit.text) + 1
    if (cost > remaining || rawRows.length >= maxRows) {
      omitted = true
      unemitted.push(hit)
      continue
    }
    emitted.add(hit.text)
    rawRows.push(hit.text)
    remaining -= cost
  }
  const rows = input.compact ? compactRows(rawRows) : rawRows
  const stop = queue.length ? "steps" : partial ? "partial" : omitted ? "output" : rows.length ? "complete" : "no_matches"
  const lines = [...rows, `STOP ${stop} ${used}/${steps}${omitted ? " clipped" : ""}`]
  let totalBytes = lines.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, -1)
  if (input.stats) {
    const statsLine = `STATS dirs=${dirCount} files=${fileCount} hits=${hits.length}`
    if (totalBytes + Buffer.byteLength(statsLine) + 1 <= bytes) {
      lines.push(statsLine)
      totalBytes += Buffer.byteLength(statsLine) + 1
    }
  }
  if (queue.length || unemitted.length) {
    const cursorId = makeCursorId()
    saveCursor({
      id: cursorId,
      queue,
      deferred: unemitted.slice(0, 64),
      emitted,
      visited,
      usedTotal: (resumed?.usedTotal ?? 0) + used,
      dirs: dirCount,
      files: fileCount,
    })
    const nextParts = [`NEXT cursor=${cursorId}`]
    if (scopePath) nextParts.push(`scope=${scopePath}`)
    const nextLine = nextParts.join(" ")
    if (totalBytes + Buffer.byteLength(nextLine) + 1 <= bytes) {
      lines.push(nextLine)
    }
  }
  return lines.join("\n")
}
