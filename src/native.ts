import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DeclInfo, ImportInfo } from "./scan"
import type { GraphFile, GraphHit } from "./graph"
import type { FrameworkHit } from "./frameworks"
import type { CursorMeta } from "./budget"
import type { Query } from "./map"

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
  resolvePreset(preset?: string | null): { steps: number; bytes: number; rows: number }
  sliceUtf8(text: string, maxBytes: number): string
  compactRows(rows: string[]): string[]
  moduleReport(
    files: GraphFile[],
    intent: string,
    matches: (s: string) => boolean,
    all: boolean,
    depth: number,
    targetFile?: string | null,
    to?: string | null,
  ): GraphHit[]
  analyzeGraph(
    files: GraphFile[],
    intent: string,
    matches: (s: string) => boolean,
    depth: number,
    changed: string[],
    wildcard: boolean,
    targetFile: string | null,
    kinds: string[],
    exportedOnly: boolean,
    to: string | null,
    toFile: string | null,
    ranges: Record<string, [number, number][]> | null,
  ): GraphHit[]
  semanticReport(
    windows: [string, string][],
    files: GraphFile[],
    mode: string,
    matches: (s: string) => boolean,
    depth: number,
    targetFile?: string | null,
    expression?: string | null,
  ): GraphHit[]
  guidance(mode?: string | null): string
  needsSymbol(input: Query): boolean
  interpret(input: Query): Query | null
  prepareQuery(input: Query, meta?: CursorMeta | null): Query | null
  ambiguity(files: GraphFile[], input: Query): string | null
  nextStep(stop: string, intent?: string | null): string | null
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
