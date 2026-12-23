import { native } from "./native"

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
  return native.scoreTerm(term, text, mode)
}

export function conceptScore(terms: string[], name: string, lines: string[], line: number): number {
  return native.conceptScore(terms, name, lines, line)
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
