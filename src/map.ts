import { lstat, open, opendir, realpath } from "node:fs/promises"
import { join } from "node:path"

export interface Query {
  query: string
  scope?: string
  intent?: "understand" | "extend" | "debug" | "test"
  zoom?: 0 | 1 | 2
  steps?: number
  bytes?: number
  ext?: string[]
}

type Candidate = { path: string; directory: boolean; score: number }
type Hit = { file: string; text: string; score: number }
type IgnoreRule = { regex: RegExp; dirOnly: boolean; negate: boolean; prefix: string }
type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const ignored = /^(node_modules|vendor|dist|build|coverage|target|__pycache__|out|generated)$/i
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift)$/i
const manifest = /^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|tsconfig\.json|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json)$/i
const entry = /(?:^|\/)(?:index|main|mod|app|server|bootstrap|cli|__main__)\./i
const safe = (name: string) => /^[\p{L}\p{N}_@()\[\]+-][\p{L}\p{N}_.@()\[\]+ -]{0,119}$/u.test(name) && !ignored.test(name)
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const limit = (n: number | undefined, min: number, max: number, fallback: number) =>
  n !== undefined && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback

const control = /^(?:if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield)$/

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []
}

function parseIgnoreLine(raw: string, prefix: string): IgnoreRule | undefined {
  let line = raw.replace(/\r$/, "").replace(/(?<!\\)[ \t]+$/, "").trimStart()
  if (!line || line.startsWith("#")) return undefined
  let negate = false
  if (line.startsWith("!")) {
    negate = true
    line = line.slice(1)
  } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
    line = line.slice(1)
  }
  if (!line) return undefined
  const dirOnly = line.endsWith("/")
  if (dirOnly) line = line.slice(0, -1)
  const anchored = line.startsWith("/") || line.includes("/")
  if (line.startsWith("/")) line = line.slice(1)
  if (!line) return undefined
  const escaped = line
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0/g, ".*")
  const regex = new RegExp(anchored ? `^${escaped}(?:$|/)` : `(?:^|/)${escaped}(?:$|/)`)
  return { regex, dirOnly, negate, prefix }
}

function isIgnoredByRules(rules: IgnoreRule[], relPath: string, directory: boolean): boolean {
  let skip = false
  for (const rule of rules) {
    if (rule.dirOnly && !directory) continue
    if (rule.prefix && !relPath.startsWith(rule.prefix + "/")) continue
    const target = rule.prefix ? relPath.slice(rule.prefix.length + 1) : relPath
    if (rule.regex.test(target)) skip = !rule.negate
  }
  return skip
}

function matchImport(line: string, isGo: boolean): string | undefined {
  if (isGo) {
    const go = /^import\s+(?:[\w.]+\s+)?"([^"]{1,120})"/.exec(line)
    if (go) return go[1]
    return undefined
  }
  const js = /\b(?:import|export)\s+(?:[^"']*\s+from\s+)?["']([^"']{1,120})["']/.exec(line)
  if (js) return js[1]
  const dyn = /\b(?:import|require)\(\s*["']([^"']{1,120})["']\s*\)/.exec(line)
  if (dyn) return dyn[1]
  const py = /^(?:from\s+([\w.]{1,120})\s+import\b|import\s+([\w.]{1,120}))/.exec(line)
  if (py) return py[1] ?? py[2]
  const rs = /^(?:pub\s+)?use\s+([\w:*{} ,]{1,120});/.exec(line)
  if (rs) return rs[1].trim()
  return undefined
}

function matchDecl(raw: string, line: string): { kind: string; name: string } | undefined {
  const goMethod = /^func\s+\([^)]{1,120}\)\s+([a-zA-Z_][\w]{0,63})\s*\(/.exec(line)
  if (goMethod) return { kind: "func", name: goMethod[1] }
  const decl = /^(?:(?:export|default|public|private|protected|pub|async|static|abstract|override)\s+)*(function|class|interface|const|let|def|fn|func|struct|type|enum|trait|mod)\s+([\w$]{1,64})\b/.exec(line)
  if (decl) return { kind: decl[1], name: decl[2] }
  if (raw !== raw.trimStart()) {
    const method = /^(?:(?:public|private|protected|async|static|override|get|set)\s+)*([a-zA-Z_$][\w$]{0,63})\s*\([^)]*\)(?:\s*:\s*[^{=;]+)?\s*\{$/.exec(line)
    if (method && !control.test(method[1])) return { kind: "method", name: method[1] }
  }
  return undefined
}

export async function map(root: string, input: Query, authorize: Authorize, signal: AbortSignal) {
  const steps = limit(input.steps, 1, 64, 24)
  const bytes = limit(input.bytes, 128, 2048, 768)
  const zoom = input.zoom ?? 1
  if ((input.scope?.length ?? 0) > 512) return "STOP invalid_scope"
  const parts = input.scope ? input.scope.split("/") : []
  if (parts.length > 8 || !parts.every(safe)) return "STOP invalid_scope"
  const exts = new Set(
    (input.ext ?? [])
      .map(e => e.trim().replace(/^\./, "").toLowerCase())
      .filter(e => /^[a-z0-9]{1,12}$/.test(e)),
  )
  const terms = [...new Set(input.query.slice(0, 200).toLowerCase().match(/[\p{L}\p{N}_]+/gu))]
    .filter(term => !/^(how|what|where|does|the|is|a|an|in|to|find|work|and|for|of|are|which)$/.test(term)).slice(0, 8)
  const matchScore = (text: string) => {
    if (!terms.length) return 0
    const lower = text.toLowerCase()
    const tokens = tokenize(text)
    let total = 0
    for (const term of terms) {
      if (tokens.includes(term)) total += 3
      else if (tokens.some(t => t.startsWith(term))) total += 2
      else if (lower.includes(term)) total += 1
    }
    return total
  }
  const matches = (text: string) => matchScore(text) > 0
  const focus = {
    understand: entry,
    debug: /error|fail|validat|guard|check/i,
    extend: /register|plugin|factory|interface|adapter/i,
    test: /test|spec|fixture/i,
  }[input.intent ?? "understand"]
  const score = (path: string) => matchScore(path) * 4 + (focus.test(path) ? 8 : 0) +
    (entry.test(path) ? 4 : 0) + (/^(src|lib|packages|app|cmd)$/.test(path) ? 10 : 0) - path.split("/").length
  const scopePath = parts.join("/")
  const hits: Hit[] = []
  const ignoreRules: IgnoreRule[] = []
  let used = 0
  let partial = false
  let singleFile = false
  const base = await realpath(root)
  const loadIgnore = async (dir: string, prefix: string) => {
    const file = join(dir, ".gitignore")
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
  if (!singleFile && parts.length > 0) await loadIgnore(base, "")
  const queue: Candidate[] = [{ path: scopePath, directory: !singleFile, score: 0 }]

  while (queue.length && used < steps) {
    signal.throwIfAborted()
    queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
    const item = queue.shift()!
    used++
    const full = join(base, item.path)
    await authorize(item.directory ? "glob" : "read", full)
    try {
      if (await realpath(full) !== full) {
        partial = true
        continue
      }
      if (item.directory) {
        let count = 0
        const children: { name: string; directory: boolean; file: boolean }[] = []
        let hasIgnore = false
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
          if (!safe(child.name) || child.isSymbolicLink()) continue
          children.push({ name: child.name, directory: child.isDirectory(), file: child.isFile() })
        }
        if (hasIgnore) await loadIgnore(full, item.path)
        for (const child of children) {
          const path = item.path ? `${item.path}/${child.name}` : child.name
          const directory = child.directory
          if (isIgnoredByRules(ignoreRules, path, directory)) continue
          const isManifest = !directory && child.file && manifest.test(child.name)
          if (isManifest) {
            if (zoom === 0) hits.push({ file: path, text: `D ${path}:1 manifest`, score: score(path) + 2 })
            continue
          }
          if (!directory && (!child.file || !source.test(path) || /\.(min|generated)\./i.test(path))) continue
          if (!directory && exts.size > 0) {
            const dot = child.name.lastIndexOf(".")
            const ext = dot >= 0 ? child.name.slice(dot + 1).toLowerCase() : ""
            if (!exts.has(ext)) continue
          }
          const priority = score(path)
          if (zoom === 0 || (!directory && (matches(path) || (!terms.length && (entry.test(path) || focus.test(path)))))) {
            const role = directory ? "/ directory" : entry.test(path) ? ":1 entry candidate" : ":1 source"
            hits.push({ file: path, text: `${directory || !entry.test(path) ? "D" : "H"} ${path}${role}`, score: priority })
          }
          if (directory || zoom > 0) queue.push({ path, directory, score: priority })
        }
        if (queue.length > 512) {
          queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
          queue.length = 512
          partial = true
        }
        continue
      }
      const handle = await open(full, "r")
      const buffer = Buffer.alloc(32769)
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      if (bytesRead > 32768) {
        partial = true
        hits.push({ file: item.path, text: `H ${item.path}:1 truncated >32KB`, score: item.score - 20 })
      }
      if (buffer.subarray(0, Math.min(bytesRead, 32768)).includes(0)) continue
      const lines = buffer.toString("utf8", 0, Math.min(bytesRead, 32768)).split("\n")
      const isGo = item.path.endsWith(".go")
      let inGoImport = false
      for (const [i, raw] of lines.entries()) {
        const line = raw.trim().slice(0, 512)
        if (!line || /^(\/\/|\/\*|\*|#)/.test(line)) continue
        if (isGo) {
          if (/^import\s*\($/.test(line)) { inGoImport = true; continue }
          if (inGoImport) {
            if (/^\)$/.test(line)) { inGoImport = false; continue }
            if (zoom === 2) {
              const blockImp = /^(?:[\w.]+\s+)?"([^"]{1,120})"/.exec(line)
              if (blockImp && (!terms.length || matches(blockImp[1]))) {
                hits.push({ file: item.path, text: `H ${item.path}:${i + 1} imports? ${blockImp[1]}`, score: item.score + 12 + matchScore(blockImp[1]) * 8 })
              }
            }
            continue
          }
        }
        const decl = matchDecl(raw, line)
        const name = decl?.name
        const weight = item.score + (focus.test(line) ? 6 : 0)
        const topLevel = raw === raw.trimStart() && (!/^(const|let)$/.test(decl?.kind ?? "") || line.startsWith("export "))
        if (name && (matches(name) || (topLevel && (matches(item.path) || (!terms.length && entry.test(item.path)))) || (!terms.length && name === "main"))) {
          hits.push({ file: item.path, text: `H ${item.path}:${i + 1} ${decl.kind} ${name}`, score: weight + 10 + matchScore(name) * 16 })
        } else if (zoom === 2) {
          const imp = matchImport(line, isGo)
          if (imp && (!terms.length || matches(line))) {
            hits.push({ file: item.path, text: `H ${item.path}:${i + 1} imports? ${imp}`, score: weight + 12 + matchScore(imp) * 8 })
          } else {
            const seen = new Set<string>()
            for (const call of line.matchAll(/\b([a-zA-Z_$][\w$]{0,63})\s*\(/g)) {
              const fn = call[1]
              if (seen.size >= 4 || seen.has(fn) || fn === name || control.test(fn) || !matches(fn)) continue
              seen.add(fn)
              const member = line[call.index! - 1] === "."
              hits.push({ file: item.path, text: `H ${item.path}:${i + 1} calls? ${fn}`, score: weight + (member ? 12 : 24) + matchScore(fn) * 4 })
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
  const rows: string[] = []
  let remaining = bytes - 56
  let omitted = false
  const sorted = hits.sort((a, b) => b.score - a.score || compare(a.text, b.text))
  const perFile = new Map<string, number>()
  const deferred: Hit[] = []
  const maxPerFile = singleFile ? Infinity : 3
  for (const hit of sorted) {
    const count = perFile.get(hit.file) ?? 0
    if (count >= maxPerFile) {
      deferred.push(hit)
      continue
    }
    const cost = Buffer.byteLength(hit.text) + 1
    if (cost > remaining || rows.length >= 12) {
      omitted = true
      continue
    }
    perFile.set(hit.file, count + 1)
    rows.push(hit.text)
    remaining -= cost
  }
  for (const hit of deferred) {
    const cost = Buffer.byteLength(hit.text) + 1
    if (cost > remaining || rows.length >= 12) {
      omitted = true
      continue
    }
    rows.push(hit.text)
    remaining -= cost
  }
  const stop = queue.length ? "steps" : partial ? "partial" : omitted ? "output" : rows.length ? "complete" : "no_matches"
  return [...rows, `STOP ${stop} ${used}/${steps}${omitted ? " clipped" : ""}`].join("\n")
}
