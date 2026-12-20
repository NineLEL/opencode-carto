export type MatchMode = "auto" | "exact" | "prefix" | "fuzzy"

export interface DeclInfo {
  kind: string
  name: string
  exported: boolean
  signature?: string
}

export interface ImportInfo {
  specifier: string
  line: number
  reexport?: boolean
  aliases?: string[]
}

const CONTROL = /^(?:if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield)$/
const HASH_COMMENT_LANGS = /\.(?:py|rb|sh|toml|yml|yaml|r)$/i
const SLASH_COMMENT_LANGS = /\.(?:[cm]?[jt]sx?|go|rs|java|kt|php|c|cpp|h|hpp|cs|swift)$/i

export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++
  }
  return i === needle.length
}

export function scoreTerm(term: string, text: string, mode: MatchMode): number {
  const lower = text.toLowerCase()
  const tokens = tokenize(text)
  if (mode === "exact") {
    if (lower === term) return 5
    if (tokens.includes(term)) return 3
    return 0
  }
  if (mode === "prefix") {
    if (lower.startsWith(term)) return 4
    if (tokens.some(t => t.startsWith(term))) return 2
    return 0
  }
  if (mode === "fuzzy") {
    if (lower === term) return 5
    if (tokens.includes(term)) return 3
    if (tokens.some(t => t.startsWith(term))) return 2
    if (lower.includes(term)) return 1
    if (term.length >= 3 && isSubsequence(term, lower)) return 0.5
    return 0
  }
  // auto
  if (lower === term) return 4
  if (tokens.includes(term)) return 3
  if (tokens.some(t => t.startsWith(term))) return 2
  if (lower.includes(term)) return 1
  return 0
}

export function stripCommentsAndStrings(source: string, filePath: string): string[] {
  const useHash = HASH_COMMENT_LANGS.test(filePath)
  const useSlash = SLASH_COMMENT_LANGS.test(filePath) || !useHash
  const out: string[] = []
  let cur = ""
  let i = 0
  let inBlock = false
  let quote: string | undefined
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "\n") {
      out.push(cur)
      cur = ""
      if (quote === "'" || quote === '"') quote = undefined
      i++
      continue
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false
        cur += "  "
        i += 2
      } else {
        cur += " "
        i++
      }
      continue
    }
    if (quote) {
      if (ch === "\\" && i + 1 < source.length) {
        cur += "  "
        i += 2
        continue
      }
      if (ch === quote) quote = undefined
      cur += " "
      i++
      continue
    }
    if (useSlash && ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { cur += " "; i++ }
      continue
    }
    if (useSlash && ch === "/" && next === "*") {
      inBlock = true
      cur += "  "
      i += 2
      continue
    }
    if (useHash && ch === "#") {
      while (i < source.length && source[i] !== "\n") { cur += " "; i++ }
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      cur += ch
      i++
      continue
    }
    cur += ch
    i++
  }
  out.push(cur)
  return out
}

export function compactSignature(raw: string, nextLine?: string, nextLines?: string[]): string {
  let sig = raw.trim()
  if (nextLines?.length && /\([^)]*$/.test(sig)) {
    for (const extra of nextLines) {
      sig = `${sig} ${extra.trim()}`
      if (sig.includes(")") || sig.includes("{")) break
    }
  } else if (nextLine && /\([^)]*$/.test(sig)) {
    sig = `${sig} ${nextLine.trim()}`
  }
  const brace = sig.indexOf("{")
  if (brace > 0) sig = sig.slice(0, brace)
  return sig.replace(/\s+/g, " ").trim().slice(0, 72)
}

export function matchDecl(raw: string, line: string, nextLine?: string, filePath = "", nextLines?: string[]): DeclInfo | undefined {
  const isGo = filePath.endsWith(".go")
  const isPy = filePath.endsWith(".py")
  const isRs = filePath.endsWith(".rs")
  const exportedPrefix = /^\s*(?:export\b|pub(?:\([^)]*\))?\s+|public\s+)/.test(raw)

  // Go receiver method
  if (isGo || /^func\s+\(/.test(line)) {
    const goMethod = /^func\s+\([^)]{1,120}\)\s+([a-zA-Z_][\w]{0,63})\s*\(/.exec(line)
    if (goMethod) {
      const name = goMethod[1]
      const exported = /^[A-Z]/.test(name)
      return { kind: "func", name, exported, signature: compactSignature(line, nextLine, nextLines) }
    }
  }

  // Standard declarations
  const decl = /^(?:(?:export|default|public|private|protected|pub(?:\([^)]*\))?|async|static|abstract|override|final|internal|open|readonly)\s+)*(function|class|interface|const|let|var|def|fn|func|struct|type|enum|trait|mod|record|protocol|namespace)\s+([\w$]{1,64})\b/.exec(line)
  if (decl) {
    const kind = decl[1]
    const name = decl[2]
    let exported = exportedPrefix
    if (isGo && /^[A-Z]/.test(name)) exported = true
    if (isPy && !name.startsWith("_") && raw === raw.trimStart()) exported = true
    if (isRs && /\bpub\b/.test(line.slice(0, decl.index + 8))) exported = true
    return { kind, name, exported, signature: compactSignature(line, nextLine, nextLines) }
  }

  // Indented bare TS/JS class method (single or multiline signature)
  if (raw !== raw.trimStart()) {
    const method = /^(?:(?:public|private|protected|async|static|override|get|set)\s+)*([a-zA-Z_$][\w$]{0,63})\s*\((?:[^)]*\)(?:\s*:\s*[^{=;]+)?\s*\{|[^)]*$)/.exec(line)
    if (method && !CONTROL.test(method[1])) {
      if (/\)\s*(?::\s*[^{=;]+)?\s*\{/.test(line) || (nextLine && /\)\s*(?::\s*[^{=;]+)?\s*\{/.test(nextLine))) {
        const exported = /^\s*(?:public|export)\s+/.test(raw)
        return { kind: "method", name: method[1], exported, signature: compactSignature(line, nextLine, nextLines) }
      }
    }
  }

  return undefined
}

// Work on masked text so delimiters in strings/comments cannot shift the scan.
export function declarationCallStart(line: string, decl: DeclInfo): number {
  if (/^(const|let|var)$/.test(decl.kind)) {
    const assignment = /=(?![=>])/.exec(line)
    return assignment ? assignment.index + 1 : line.length
  }
  if (!/^(function|method|func|fn|def)$/.test(decl.kind)) return line.length
  const receiverEnd = decl.kind === "func" && /^func\s*\(/.test(line) ? line.indexOf(")") + 1 : 0
  const name = line.indexOf(decl.name, receiverEnd)
  const open = line.indexOf("(", name + decl.name.length)
  if (name < 0 || open < 0) return line.length
  let depth = 1
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === "(") depth++
    if (line[i] === ")" && --depth === 0) {
      const body = line.indexOf(decl.kind === "def" ? ":" : "{", i + 1)
      return body < 0 ? line.length : body + 1
    }
  }
  return line.length
}

export function extractImports(rawLines: string[], filePath: string): ImportInfo[] {
  const results: ImportInfo[] = []
  const isGo = filePath.endsWith(".go")
  const isPy = filePath.endsWith(".py")
  const isRs = filePath.endsWith(".rs")
  const isC = /\.(?:c|cpp|cc|cxx|h|hpp)$/i.test(filePath)
  const isRb = filePath.endsWith(".rb")
  const isJvmOrSwift = /\.(?:java|kt|swift)$/i.test(filePath)
  const isCs = filePath.endsWith(".cs")
  const isPhp = filePath.endsWith(".php")
  let inGoBlock = false
  let pendingFromLine: number | undefined
  let pendingText = ""
  let pendingReexport = false

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim().slice(0, 512)
    if (!line || /^(\/\/|\/\*|\*)/.test(line)) continue

    if (isC) {
      const inc = /^#include\s+[<"]([^>"]{1,120})[>"]/.exec(line)
      if (inc) results.push({ specifier: inc[1], line: i + 1 })
      continue
    }

    if (isRb) {
      const rb = /^(?:require_relative|require)\s+["']([^"']{1,120})["']/.exec(line)
      if (rb) results.push({ specifier: rb[1], line: i + 1 })
      continue
    }

    if (isJvmOrSwift) {
      const imp = /^import\s+(?:static\s+)?([\w.*]{1,120})/.exec(line)
      if (imp) results.push({ specifier: imp[1], line: i + 1 })
      continue
    }

    if (isCs) {
      const us = /^using\s+(?:static\s+)?([\w.]{1,120});/.exec(line)
      if (us) results.push({ specifier: us[1], line: i + 1 })
      continue
    }

    if (isPhp) {
      const ph = /^(?:use\s+([\w\\]{1,120})|(?:require|include)(?:_once)?\s*\(?\s*["']([^"']{1,120})["'])/.exec(line)
      if (ph) results.push({ specifier: ph[1] ?? ph[2], line: i + 1 })
      continue
    }

    if (isGo) {
      if (/^import\s*\($/.test(line)) { inGoBlock = true; continue }
      if (inGoBlock) {
        if (/^\)$/.test(line)) { inGoBlock = false; continue }
        const blockImp = /^(?:([\w.]+)\s+)?"([^"]{1,120})"/.exec(line)
        if (blockImp) {
          results.push({ specifier: blockImp[2], line: i + 1, aliases: blockImp[1] ? [blockImp[1]] : undefined })
        }
        continue
      }
      const goSingle = /^import\s+(?:([\w.]+)\s+)?"([^"]{1,120})"/.exec(line)
      if (goSingle) results.push({ specifier: goSingle[2], line: i + 1, aliases: goSingle[1] ? [goSingle[1]] : undefined })
      continue
    }

    if (isPy) {
      if (line.startsWith("#")) continue
      const py = /^(?:from\s+([\w.]{1,120})\s+import\s+(.+)|import\s+([\w.]{1,120})(?:\s+as\s+(\w+))?)/.exec(line)
      if (py) {
        const spec = py[1] ?? py[3]
        const aliases: string[] = []
        if (py[2]) {
          for (const part of py[2].split(",")) {
            const asMatch = /(\w+)\s+as\s+(\w+)/.exec(part)
            if (asMatch) aliases.push(asMatch[1], asMatch[2])
            else if (/^\w+$/.test(part.trim())) aliases.push(part.trim())
          }
        } else if (py[4]) {
          aliases.push(py[3], py[4])
        }
        results.push({ specifier: spec, line: i + 1, aliases: aliases.length ? aliases : undefined })
      }
      continue
    }

    if (isRs) {
      const rs = /^(?:pub\s+)?use\s+([\w:*{} ,]{1,120});/.exec(line)
      if (rs) results.push({ specifier: rs[1].trim(), line: i + 1, reexport: line.startsWith("pub ") })
      continue
    }

    // JS/TS multiline import / export ... from
    if (pendingFromLine !== undefined) {
      pendingText += " " + line.replace(/\s+\/\/.*$/, "")
      const end = /\bfrom\s+["']([^"']{1,120})["']/.exec(pendingText)
      if (end) {
        results.push({
          specifier: end[1],
          line: pendingFromLine,
          reexport: pendingReexport,
          aliases: extractAliases(pendingText),
        })
        pendingFromLine = undefined
        pendingText = ""
      } else if (pendingText.length > 1024 || /;\s*$/.test(line)) {
        pendingFromLine = undefined
        pendingText = ""
      }
      continue
    }

    if (/^(?:import|export)\s+(?:type\s+)?\{[^}]*$/.test(line)) {
      pendingFromLine = i + 1
      pendingText = line.replace(/\s+\/\/.*$/, "")
      pendingReexport = line.startsWith("export")
      continue
    }

    const js = /^(import|export)\s+(?:[^"']*\s+from\s+)?["']([^"']{1,120})["']/.exec(line)
    if (js) {
      results.push({
        specifier: js[2],
        line: i + 1,
        reexport: js[1] === "export",
        aliases: extractAliases(line),
      })
      continue
    }

    const dyn = /\b(?:import|require)\(\s*["']([^"']{1,120})["']\s*\)/.exec(line)
    if (dyn) results.push({ specifier: dyn[1], line: i + 1 })
  }

  return results
}

function extractAliases(statement: string): string[] | undefined {
  // Match each binding independently so exact queries work on either side of `as`.
  const clause = /^(?:import|export)\s+(.*?)\s+from\s+["']/.exec(statement)?.[1]
  if (!clause) return undefined
  const names: string[] = []
  for (const part of clause.replace(/\/\*.*?\*\//g, " ").replace(/[{}]/g, "").split(",")) {
    const binding = /^(?:type\s+)?([a-zA-Z_$][\w$]{0,127}|\*)(?:\s+as\s+([a-zA-Z_$][\w$]{0,127}))?$/.exec(part.trim())
    if (!binding) continue
    if (binding[1] !== "*") names.push(binding[1])
    if (binding[2]) names.push(binding[2])
  }
  return names.length ? names : undefined
}
