import {
  declarationCallStart,
  extractImports,
  isTypeScriptLike,
  matchDecl,
  stripCommentsAndStrings,
  type ImportInfo,
  type DeclInfo,
} from "./scan"
import { parseTypeScript } from "./syntax"
import { TEST_FILE } from "./git"

type SymbolInfo = {
  name: string
  line: number
  exported: boolean
  default: boolean
  referenced: boolean
  kind?: string
  aliases?: string[]
}
type Call = {
  name: string
  line: number
  col: number
  owner: string
  receiver?: string
  local?: string
  reference?: boolean
}
export type GraphFile = {
  file: string
  symbols: SymbolInfo[]
  calls: Call[]
  imports: (ImportInfo & { target?: string })[]
}
type Parsed = { decls: Map<number, DeclInfo>; graph: GraphFile }
const index = new Map<string, Parsed>()
const callable = /^(function|method|func|fn|def)$/
const skip =
  /^(async|if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield|import|require)$/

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
      parsed.decls.size + parsed.graph.calls.length + parsed.graph.imports.length <= 2048
    ) {
      index.set(key, parsed)
      while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
    }
    return { ...parsed, reused: false }
  }
  const stripped = stripCommentsAndStrings(content, file)
  const decls = new Map<number, DeclInfo>()
  const imports = extractImports(lines, file)
  const importLines = new Set(imports.map((imp) => imp.line - 1))
  const symbols: SymbolInfo[] = []
  const calls: Call[] = []
  const stack: { name: string; level: number }[] = []
  const mentions = new Map<string, number>()
  const python = file.endsWith(".py")
  let level = 0
  let pending = ""
  let incomplete = false
  for (let i = 0; i < lines.length; i++) {
    if (decls.size + calls.length >= 16384) {
      incomplete = true
      break
    }
    const raw = lines[i]
    const masked = stripped[i] ?? ""
    if (masked.trimStart().length > 4096) incomplete = true
    const text = masked.trimStart().slice(0, 4096)
    for (const expression of raw.matchAll(/\$\{([^}]{1,512})\}/g)) {
      for (const word of expression[1].match(/[\w$]+/g) ?? []) mentions.set(word, (mentions.get(word) ?? 0) + 1)
    }
    if (!text || importLines.has(i)) continue
    const indent = masked.length - masked.trimStart().length
    if (python || file.endsWith(".rb")) while (stack.length && indent <= stack.at(-1)!.level) stack.pop()
    const next = lines.slice(i + 1, i + 4).map((s) => s.trim().slice(0, 200))
    const decl = matchDecl(raw, raw.trim().slice(0, 512), next[0], file, next)
    if (decl) decls.set(i, decl)
    for (const word of text.match(/[\w$]+/g) ?? []) mentions.set(word, (mentions.get(word) ?? 0) + 1)
    const fn =
      decl &&
      (callable.test(decl.kind) ||
        (/^(const|let|var)$/.test(decl.kind) && /=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*=>)/.test(text)))
    if (decl && fn) {
      symbols.push({
        name: decl.name,
        line: i + 1,
        exported: decl.exported,
        default: /^export\s+default\b/.test(text),
        referenced: decl.kind === "method",
      })
      if (python || file.endsWith(".rb")) stack.push({ name: decl.name, level: indent })
      else pending = decl.name
    }
    const start = decl ? declarationCallStart(text, decl) : 0
    for (const token of text.matchAll(/[{}]|\b([a-zA-Z_$][\w$]{0,63})\s*\(/g)) {
      if (token[0] === "{") {
        if (pending && !python) {
          stack.push({ name: pending, level })
          pending = ""
        }
        level++
      } else if (token[0] === "}") {
        level = Math.max(0, level - 1)
        if (!python) while (stack.length && stack.at(-1)!.level >= level) stack.pop()
      } else if (token.index >= start && !skip.test(token[1])) {
        const before = text.slice(0, token.index)
        if (/\bfunction\s*\*?\s*$/.test(before)) continue
        const receiver = /([\w$]+)\??\.$/.exec(before)?.[1] ?? (before.endsWith(".") ? "?" : undefined)
        calls.push({
          name: token[1],
          line: i + 1,
          col: indent + token.index + 1,
          owner: pending || stack.at(-1)?.name || "<module>",
          receiver,
        })
      }
    }
    if (pending && (/=>/.test(text) || /;\s*$/.test(text))) pending = ""
  }
  for (const s of symbols) if ((mentions.get(s.name) ?? 0) > 1) s.referenced = true
  const result = { decls, graph: { file, symbols, calls, imports } }
  if (cache && !incomplete && decls.size + calls.length + imports.length <= 2048) {
    index.set(key, result)
    while (index.size > Math.min(256, limit)) index.delete(index.keys().next().value!)
  }
  return { ...result, reused: false, incomplete }
}

export type GraphIntent =
  "references" | "callers" | "callees" | "trace" | "tests" | "changed-impact" | "cycles" | "unused"
export type GraphHit = {
  file: string
  line: number
  col?: number
  symbol: string
  text: string
  score: number
  conf: "H" | "R"
  kind: string
  target?: string
  hop?: number
}
type Edge = { from: string; to: string; file: string; call: Call; resolved: boolean }
const id = (file: string, name: string) => file + ":" + name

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
) {
  const byFile = new Map(files.map((f) => [f.file, f]))
  const nodes = new Map<string, SymbolInfo & { file: string }>()
  const byName = new Map<string, string[]>()
  const outgoing = new Map<string, Edge[]>()
  const incoming = new Map<string, Edge[]>()
  const hits: GraphHit[] = []
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key) ?? []
    list.push(value)
    map.set(key, list)
  }
  for (const f of files)
    for (const s of f.symbols) {
      const key = id(f.file, s.name)
      nodes.set(key, { ...s, file: f.file })
      add(byName, s.name, key)
    }
  function follow(file: string, name: string, seen = new Set<string>()): string | undefined {
    const key = id(file, name)
    if (nodes.get(key)?.exported) return key
    if (seen.has(key) || seen.size >= 24) return
    seen.add(key)
    const f = byFile.get(file)
    if (!f) return
    const alias = f.symbols.find((s) => s.aliases?.includes(name))
    if (alias) return id(file, alias.name)
    if (name === "default") {
      const def = f.symbols.find((s) => s.default)
      if (def) return id(file, def.name)
    }
    for (const imp of f.imports) {
      if (!imp.reexport || !imp.target || imp.typeOnly) continue
      const b = imp.bindings?.find((b) => b.local === name || b.local === "*")
      if (!b) continue
      const found = follow(imp.target, b.original === "*" ? name : b.original, seen)
      if (found) return found
    }
  }
  const used = new Set<string>()
  for (const f of files) {
    const bindings = new Map<string, { target?: string; original: string }>()
    for (const imp of f.imports)
      for (const b of imp.bindings ?? []) {
        if (!imp.reexport && !imp.typeOnly) bindings.set(b.local, { target: imp.target, original: b.original })
      }
    for (const c of f.calls) {
      const binding = bindings.get(c.receiver ?? c.name)
      if (c.reference && intent !== "references") continue
      if (c.receiver && !c.local && binding?.original !== "*") continue
      const name = binding && !c.receiver ? binding.original : c.name
      const local = id(f.file, name)
      const known = c.local
        ? id(f.file, c.local)
        : binding
          ? binding.target && follow(binding.target, name)
          : !isTypeScriptLike(f.file) && nodes.has(local)
            ? local
            : undefined
      const candidates = byName.get(name)
      const to =
        known ||
        (binding?.target
          ? id(binding.target, name)
          : !binding && candidates?.length === 1
            ? candidates[0]
            : id("?", name))
      const edge = { from: id(f.file, c.owner), to, file: f.file, call: c, resolved: !!known }
      add(incoming, to, edge)
      add(outgoing, edge.from, edge)
      used.add(to)
      if (
        (intent === "dependents" || intent === "impact") &&
        (!targetFile || to.startsWith(targetFile + ":")) &&
        (matches(nodes.get(to)?.name ?? name) || matches(c.name))
      ) {
        const test = intent === "impact" && TEST_FILE.test(f.file)
        const alias = c.name !== name ? ` as ${c.name}` : ""
        hits.push({
          file: f.file,
          line: c.line,
          col: c.col,
          symbol: c.name,
          kind: "call",
          target: to,
          conf: "H",
          score: known ? 66 : 42,
          text: `H ${f.file}:${c.line} ${test ? "tests?" : "calls?"} ${nodes.get(to)?.name ?? name}${alias}`,
        })
      }
    }
  }
  if (intent === "dependents" || intent === "impact") return hits
  if (intent === "unused") {
    for (const [key, n] of nodes)
      if (!n.exported && !n.referenced && !used.has(key) && (wildcard || matches(n.name)) && !TEST_FILE.test(n.file)) {
        hits.push({
          ...n,
          symbol: n.name,
          text: `H ${n.file}:${n.line} unused? ${n.name}`,
          conf: "H",
          kind: "unused",
          score: 50,
        })
      }
    return hits
  }
  if (intent === "cycles") {
    const active = new Set<string>(),
      done = new Set<string>(),
      path: string[] = []
    function visit(file: string) {
      if (done.has(file)) return
      active.add(file)
      path.push(file)
      for (const imp of byFile.get(file)?.imports ?? []) {
        if (!imp.target || imp.typeOnly) continue
        if (!active.has(imp.target)) visit(imp.target)
        else {
          const cycle = [...path.slice(path.indexOf(imp.target)), imp.target]
          const label =
            cycle.length > 8 ? [...cycle.slice(0, 3), `...(${cycle.length - 6})`, ...cycle.slice(-3)] : cycle
          if (wildcard || cycle.some(matches))
            hits.push({
              file,
              line: imp.line,
              symbol: imp.target,
              target: imp.target,
              kind: "cycle",
              conf: "R",
              score: 85,
              text: `R ${file}:${imp.line} cycle ${label.join(" -> ")}`,
            })
        }
      }
      path.pop()
      active.delete(file)
      done.add(file)
    }
    for (const file of byFile.keys()) visit(file)
    return hits
  }
  const forward = intent === "callees"
  const links = forward ? outgoing : incoming
  const seen = new Set<string>()
  let frontier = [...links.keys()].filter((k) => {
    const node = nodes.get(k)
    if (targetFile && !k.startsWith(targetFile + ":")) return false
    if ((exportedOnly && !node?.exported) || (kinds.size && !kinds.has(node?.kind ?? "function"))) return false
    if (intent === "changed-impact")
      return !!node && changed.has(node.file) && (wildcard || matches(node.file) || matches(node.name))
    const name = k.slice(k.lastIndexOf(":") + 1)
    return wildcard || matches(name) || matches(name.split(".").at(-1)!)
  })
  if (intent === "changed-impact")
    for (const f of files) {
      if (changed.has(f.file) && (wildcard || matches(f.file)))
        hits.push({
          file: f.file,
          line: 1,
          symbol: f.file,
          kind: "changed",
          conf: "R",
          score: 105,
          text: `R ${f.file}:1 changed`,
        })
      for (const imp of f.imports)
        if (imp.target && changed.has(imp.target) && (wildcard || matches(imp.target))) {
          hits.push({
            file: f.file,
            line: imp.line,
            symbol: imp.target,
            target: imp.target,
            kind: "consumer",
            conf: "R",
            score: 80,
            text: `R ${f.file}:${imp.line} consumes ${imp.target}`,
          })
        }
    }
  for (let hop = 1; hop <= depth && frontier.length; hop++) {
    const next: string[] = []
    for (const key of frontier) {
      if (seen.has(key)) continue
      seen.add(key)
      for (const e of links.get(key) ?? []) {
        next.push(forward ? e.to : e.from)
        const test = TEST_FILE.test(e.file)
        if (intent === "tests" && !test) continue
        const conf = e.resolved ? "R" : "H"
        const label = e.call.reference ? "references" : test ? "tests" : "calls"
        const external = !e.to.startsWith(e.file + ":")
        hits.push({
          file: e.file,
          line: e.call.line,
          col: e.call.col,
          symbol: e.call.owner,
          target: e.to,
          kind: label,
          conf,
          hop,
          score: 100 - hop * 5 - (e.resolved ? 0 : 20) + (external ? 2 : 0),
          text: `${conf} ${e.file}:${e.call.line} hop=${hop} ${e.call.owner} ${label}${e.resolved ? "" : "?"} ${e.to}`,
        })
      }
    }
    frontier = next
  }
  return hits
}
