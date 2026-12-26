import { native } from "./native"
import type { GraphFile } from "./graph"

export type MatchMode = "auto" | "exact" | "prefix" | "fuzzy"

export function isTypeScriptLike(filePath: string): boolean {
  return native.isTypescriptLike(filePath)
}

export interface DeclInfo {
  kind: string
  name: string
  exported: boolean
  signature?: string
}

export interface ImportInfo {
  typeOnly?: boolean
  bindings?: { original: string; local: string; typeOnly?: boolean }[]
  specifier: string
  line: number
  reexport?: boolean
  aliases?: string[]
}

export function tokenize(text: string): string[] {
  return native.tokenize(text)
}

export function scoreTerm(term: string, text: string, mode: MatchMode): number {
  if (mode !== "fuzzy" && !text.toLowerCase().includes(term)) return 0
  return native.scoreTerm(term, text, mode)
}

export type ConceptDoc = { name: string; calls: string; dependencies: string; comment: string; neighbors: number[] }

// Build a bounded page-local corpus from already authorized syntax facts.
export function addConceptDocs(docs: ConceptDoc[], graph: GraphFile, lines: string[], decls: [number, DeclInfo][]) {
  const start = docs.length
  const local = new Map<string, number>()
  for (const [i, decl] of decls) {
    if (docs.length >= 8192) break
    const comments = []
    for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
      const line = lines[j]?.trim().slice(0, 256)
      if (!line || !/^(?:\/\/|\/\*|\*|#|--)/.test(line)) break
      comments.push(line)
    }
    local.set(decl.name, local.has(decl.name) ? -1 : docs.length)
    docs.push({ name: decl.name, calls: "", dependencies: "", comment: comments.join(" "), neighbors: [] })
  }
  if (start === docs.length) return start
  const imports = new Map<string, string>()
  for (const imp of graph.imports) {
    if (imp.reexport || imp.typeOnly) continue
    for (const binding of imp.bindings ?? []) {
      if (!binding.typeOnly) imports.set(binding.local, `${binding.original} ${imp.specifier}`)
    }
  }
  for (const call of graph.calls) {
    const owner = local.get(call.owner)
    if (call.reference || owner === undefined || owner < 0) continue
    const doc = docs[owner]
    if (doc.calls.length >= 512) continue
    doc.calls += ` ${call.name.slice(0, 128)}`
    const key = call.receiver ?? call.name
    const dependency = imports.get(key)
    if (dependency && doc.dependencies.length < 512) doc.dependencies += ` ${dependency.slice(0, 128)}`
    const neighbor = local.get(key)
    if (!call.receiver && neighbor !== undefined && neighbor >= 0 && neighbor !== owner && doc.neighbors.length < 8)
      doc.neighbors.push(neighbor)
  }
  return start
}

export function conceptScores(query: string, docs: ConceptDoc[]) {
  if (typeof native.conceptScores === "function") return native.conceptScores(query, docs)
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_$]+/)
    .filter((t) => t.length >= 2)
  if (!terms.length) return docs.map(() => 0)
  return docs.map((doc) => {
    const hay = `${doc.name} ${doc.calls} ${doc.dependencies} ${doc.comment}`.toLowerCase()
    let score = 0
    for (const term of terms) if (hay.includes(term)) score++
    return score
  })
}

export function stripCommentsAndStrings(source: string, filePath: string): string[] {
  return native.stripCommentsAndStrings(source, filePath)
}

export function compactSignature(raw: string, nextLine?: string, nextLines?: string[]): string {
  return native.compactSignature(raw, nextLine ?? null, nextLines ?? null)
}

export function matchDecl(
  raw: string,
  line: string,
  nextLine?: string,
  filePath = "",
  nextLines?: string[],
): DeclInfo | undefined {
  return native.matchDecl(raw, line, nextLine ?? null, filePath, nextLines ?? null) ?? undefined
}

export function declarationCallStart(line: string, decl: DeclInfo): number {
  return native.declarationCallStart(line, decl)
}

export function extractImports(rawLines: string[], filePath: string): ImportInfo[] {
  return native.extractImports(rawLines, filePath)
}
