import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DeclInfo, ImportInfo } from "./scan"
import type { GraphFile, GraphHit } from "./graph"
import type { FrameworkHit } from "./frameworks"
import type { CursorMeta } from "./budget"
import type { Query } from "./map"
import type { PersistedFileEntry } from "./cache"
import type { CartoConfig } from "./config"
import type { StackFrame } from "./git"

export interface NativeDeclEntry {
  line: number
  decl: DeclInfo
}

export interface NativeParseResult {
  graph: GraphFile
  decls: NativeDeclEntry[]
  incomplete: boolean
}

export interface NativeCachedParseResult extends NativeParseResult {
  reused: boolean
}

export interface NativeCachedFileRef {
  key: string
  file: string
  targets: (string | null)[]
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

export interface NativeParsedTsConfig {
  extendsRel?: string
  baseUrl?: string
  paths?: { pattern: string; targets: string[] }[]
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
  parseFileCached(
    key: string,
    file: string,
    lines: string[],
    content: string,
    useCache: boolean,
    limit: number,
  ): NativeCachedParseResult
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
  analyzeCached(
    refs: NativeCachedFileRef[],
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
  ): GraphHit[] | null
  cacheGraphFile(key: string, graph: GraphFile, limit: number): void
  touchCachedFile(key: string): boolean
  NativePathFilter: new (
    includePatterns: string[],
    excludePatterns: string[],
    exts: string[],
    explicitScope?: string | null,
  ) => {
    addIgnoreRule(rule: NativeIgnoreRule): void
    isIgnored(relPath: string, directory: boolean): boolean
    isEligible(relPath: string, directory: boolean): boolean
  }
  semanticReportEdges(
    windows: [string, string][],
    edges: [string, string, string][],
    mode: string,
    matches: (s: string) => boolean,
    depth: number,
    targetFile?: string | null,
    expression?: string | null,
    exportedOnly?: boolean | null,
    kinds?: string[] | null,
  ): GraphHit[]
  guidance(mode?: string | null): string
  needsSymbol(input: Query): boolean
  interpret(input: Query): Query | null
  prepareQuery(input: Query, meta?: CursorMeta | null): Query | null
  ambiguity(files: GraphFile[], input: Query): string | null
  ambiguityCached(refs: NativeCachedFileRef[], input: Query): { hit: boolean; message?: string }
  nextStep(stop: string, intent?: string | null): string | null
  hashContent(content: string): string
  computeStampId(
    base: string,
    scope: string | null,
    complete: boolean,
    files: { relPath: string; mtimeMs: number; size: number; hash: string }[],
  ): string
  parsePersistentCache(
    rawJson: string,
    maxAgeMs: number,
    maxEntries: number,
    now: number,
  ): [string, PersistedFileEntry][]
  serializePersistentCache(
    entries: [string, PersistedFileEntry][],
    maxAgeMs: number,
    maxEntries: number,
    now: number,
    maxBytes: number,
  ): string | null
  parseCartoConfig(rawJson: string): CartoConfig
  factIdentity(root: string, file: string): string
  factSlot(id: string, limit: number): string
  validateFactPayload(
    raw: string,
    expectedId: string,
    file: string,
    content: string,
    now: number,
    maxAge: number,
  ): GraphFile | null
  encodeFactPayload(id: string, content: string, graph: GraphFile, now: number): string | null
  parseStackTrace(query: string): StackFrame[]
  parseSymbolHistory(stdout: string): string[]
  parseDiffRanges(stdout: string): [number, number][]
  parseGitStatusZ(stdout: string): string[]
  parseCochangeLog(stdout: string, targets: string[], matchByTerm: boolean): [string, number][]
  parseTsConfig(rawText: string): NativeParsedTsConfig | null
  parseLuauRc(rawText: string): [string, string][]
  parseRojoProject(rawText: string): [string, string][]
  stemName(relPath: string): string
  isCompanionFile(targetFile: string, candidateFile: string): boolean
  parsePnpmWorkspace(yaml: string): string[]
  resolvePackageExportChoices(manifest: Record<string, unknown>, spec: string, pkgName: string): string[]
  isSafeName(name: string): boolean
  isDefaultIgnoredDir(relPath: string, explicitScope?: string | null): boolean
  validateScope(raw?: string | null): string[] | null
  formatHit(hit: Record<string, unknown>, format?: string | null): string
  buildPeekLines(rawLines: string[], anchorLine: number, count: number, baseLine: number): string[]
  diversifyIndices(files: string[], single: boolean, limit: number): number[]
}

function isMuslLinux(): boolean {
  if (process.platform !== "linux") return false
  if (existsSync("/etc/alpine-release")) return true
  try {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined
    if (report?.header && !report.header.glibcVersionRuntime) return true
  } catch {
    // ignore
  }
  return false
}

function platformBinaries(platform = process.platform, arch = process.arch): string[] {
  if (platform === "win32" && arch === "x64") return ["carto.win32-x64-msvc.node"]
  if (platform === "win32" && arch === "arm64") return ["carto.win32-arm64-msvc.node"]
  if (platform === "linux" && arch === "x64") {
    return isMuslLinux()
      ? ["carto.linux-x64-musl.node", "carto.linux-x64-gnu.node"]
      : ["carto.linux-x64-gnu.node"]
  }
  if (platform === "linux" && arch === "arm64") {
    return isMuslLinux()
      ? ["carto.linux-arm64-musl.node", "carto.linux-arm64-gnu.node"]
      : ["carto.linux-arm64-gnu.node"]
  }
  if (platform === "darwin" && arch === "arm64") return ["carto.darwin-arm64.node"]
  if (platform === "darwin" && arch === "x64") return ["carto.darwin-x64.node"]
  return ["carto.node"]
}

function loadNative(): CartoNative {
  const require = createRequire(import.meta.url)
  const dir = dirname(fileURLToPath(import.meta.url))
  const binaries = platformBinaries()
  const candidates: string[] = []
  for (const binary of binaries) {
    candidates.push(join(dir, "..", "native", binary), join(dir, "native", binary))
  }
  candidates.push(join(dir, "..", "native", "carto.node"), join(dir, "native", "carto.node"))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return require(candidate) as CartoNative
    }
  }
  const hasRustSource = existsSync(join(dir, "..", "Cargo.toml"))
  const recovery = hasRustSource
    ? 'Run "bun run build:native" to compile carto-napi from source.'
    : "No prebuilt binary is bundled for this platform in this install. Upgrade to the latest opencode-carto release, build from source (https://github.com/NineLEL/opencode-carto), or pin opencode-carto@4.0.0 for pure-JS fallback."
  throw new Error(
    `Missing native Rust addon for ${process.platform}/${process.arch} (checked: ${candidates.join(", ")}). ${recovery}`,
  )
}

export const native: CartoNative = loadNative()
