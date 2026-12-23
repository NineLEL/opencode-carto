import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DeclInfo, ImportInfo } from "./scan"
import type { GraphFile } from "./graph"
import type { FrameworkHit } from "./frameworks"

export interface NativeDeclEntry {
  line: number
  decl: DeclInfo
}

export interface NativeParseResult {
  graph: GraphFile
  decls: NativeDeclEntry[]
  incomplete: boolean
}

export interface NativeCompiledGlob {
  pattern: string
  dirOnly: boolean
}

export interface NativeIgnoreRule {
  pattern: string
  dirOnly: boolean
  negate: boolean
  prefix: string
}

export interface CartoNative {
  isTypescriptLike(filePath: string): boolean
  tokenize(text: string): string[]
  scoreTerm(term: string, text: string, mode: string): number
  conceptScore(terms: string[], name: string, lines: string[], line: number): number
  stripCommentsAndStrings(source: string, filePath: string): string[]
  compactSignature(raw: string, nextLine?: string | null, nextLines?: string[] | null): string
  matchDecl(
    raw: string,
    line: string,
    nextLine?: string | null,
    filePath?: string | null,
    nextLines?: string[] | null,
  ): DeclInfo | null
  declarationCallStart(line: string, decl: DeclInfo): number
  extractImports(rawLines: string[], filePath: string): ImportInfo[]
  parseTypescript(file: string, text: string): NativeParseResult
  parseNonTsFile(file: string, lines: string[], content: string): NativeParseResult
  detectFrameworkHits(filePath: string, rawLines: string[], mode: string): FrameworkHit[]
  compileGlob(pattern: string): NativeCompiledGlob | null
  parseIgnoreLine(raw: string, prefix: string): NativeIgnoreRule | null
  isIgnoredByRules(rules: NativeIgnoreRule[], relPath: string, directory: boolean): boolean
  matchesGlobs(globs: NativeCompiledGlob[], relPath: string, directory: boolean): boolean
  normalizePosix(path: string): string
}

function loadNative(): CartoNative {
  const require = createRequire(import.meta.url)
  const dir = dirname(fileURLToPath(import.meta.url))
  const candidates = [join(dir, "..", "native", "carto.node"), join(dir, "native", "carto.node")]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return require(candidate) as CartoNative
    }
  }
  throw new Error(
    `Missing native Rust addon (checked: ${candidates.join(", ")}). Run "bun run build:native" to compile carto-napi.`,
  )
}

export const native: CartoNative = loadNative()
