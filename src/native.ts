import { createRequire } from "node:module"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ConceptDoc, DeclInfo, ImportInfo } from "./scan"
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

export interface NativeBatchParseItem {
  key: string
  file: string
  content: string
}

export interface NativeSlimParseResult {
  imports: ImportInfo[]
  incomplete: boolean
  reused: boolean
  cached: boolean
  graph?: GraphFile
}

export interface NativeDiskParseItem {
  path: string
  file: string
  keyPrefix: string
  readLimit: number
  expectedSize: number
}

export interface NativeDiskSlimParseResult {
  ok: boolean
  stale: boolean
  binary: boolean
  truncated: boolean
  key: string
  hash: string
  size: number
  imports: ImportInfo[]
  incomplete: boolean
  reused: boolean
  cached: boolean
  graph?: GraphFile
}

export interface NativeTermMatcher {
  terms: string[]
  mode: string
  strict: boolean
}

export interface NativeAnalyzeResult {
  snapshotId: number
  hits: GraphHit[]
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

export interface NativeParsedCargoToml {
  packageName?: string
  libName?: string
  libPath?: string
  binPaths?: string[]
  workspaceMembers?: string[]
  workspaceExclude?: string[]
  pathDeps?: [string, string][]
}

export interface CartoNative {
  isTypescriptLike(filePath: string): boolean
  tokenize(text: string): string[]
  scoreTerm(term: string, text: string, mode: string): number
  conceptScores?(query: string, docs: ConceptDoc[]): number[]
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
  parseFilesSlimBatch?(items: NativeBatchParseItem[], useCache: boolean, limit: number): NativeSlimParseResult[]
  readAndParseSlimBatch?(items: NativeDiskParseItem[], useCache: boolean, limit: number): NativeDiskSlimParseResult[]
  touchCachedBatch?(keys: string[]): boolean
  getCachedGraph?(key: string): GraphFile | null
  detectFrameworkHits(filePath: string, rawLines: string[], mode: string): FrameworkHit[]
  relationshipFacts?(file: string, source: string): import("./relationships").Facts | null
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
    matches: ((s: string) => boolean) | null,
    depth: number,
    changed: string[],
    wildcard: boolean,
    targetFile: string | null,
    kinds: string[],
    exportedOnly: boolean,
    to: string | null,
    toFile: string | null,
    ranges: Record<string, [number, number][]> | null,
    exactQuery?: string | null,
    termMatcher?: NativeTermMatcher | null,
  ): NativeAnalyzeResult | GraphHit[] | null
  analyzeCachedById?(
    snapshotId: number,
    intent: string,
    matches: ((s: string) => boolean) | null,
    depth: number,
    changed: string[],
    wildcard: boolean,
    targetFile: string | null,
    kinds: string[],
    exportedOnly: boolean,
    to: string | null,
    toFile: string | null,
    ranges: Record<string, [number, number][]> | null,
    exactQuery?: string | null,
    termMatcher?: NativeTermMatcher | null,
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
  ambiguityCached(refs: NativeCachedFileRef[], input: Query): { hit: boolean; snapshotId?: number; message?: string }
  ambiguityCachedById?(snapshotId: number, input: Query): { hit: boolean; snapshotId?: number; message?: string }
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
  parseCargoToml?(rawText: string): NativeParsedCargoToml | null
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

export const PREBUILT_NATIVE_BINARIES = [
  "carto.win32-x64-msvc.node",
  "carto.win32-arm64-msvc.node",
  "carto.linux-x64-gnu.node",
  "carto.linux-arm64-gnu.node",
  "carto.linux-x64-musl.node",
  "carto.linux-arm64-musl.node",
  "carto.darwin-arm64.node",
  "carto.darwin-x64.node",
] as const

export interface LibcProbe {
  platform?: NodeJS.Platform
  arch?: string
  getReport?: () => { header?: { glibcVersionRuntime?: string }; sharedObjects?: string[] } | undefined
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
  listDir?: (path: string) => string[]
}

export function isMuslLinux(probe: LibcProbe = {}): boolean {
  const platform = probe.platform ?? process.platform
  if (platform !== "linux") return false
  const arch = probe.arch ?? process.arch
  const fileExists = probe.fileExists ?? existsSync
  const readFile = probe.readFile ?? ((path: string) => readFileSync(path, "utf8"))
  const listDir = probe.listDir ?? readdirSync
  const getReport =
    probe.getReport ??
    (() =>
      process.report?.getReport?.() as
        { header?: { glibcVersionRuntime?: string }; sharedObjects?: string[] } | undefined)

  try {
    const report = getReport()
    if (report?.header?.glibcVersionRuntime) return false
    if (
      Array.isArray(report?.sharedObjects) &&
      report.sharedObjects.some((entry) => entry.includes("libc.musl-") || entry.includes("ld-musl-"))
    ) {
      return true
    }
    if (report?.header && !report.header.glibcVersionRuntime) return true
  } catch {
    // Fall through to filesystem libc checks
  }

  if (fileExists("/etc/alpine-release")) return true
  const ldMuslArch = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch
  if (fileExists(`/lib/ld-musl-${ldMuslArch}.so.1`)) return true
  try {
    if (listDir("/lib").some((entry) => entry.startsWith("ld-musl-"))) return true
  } catch {
    // ignore
  }
  try {
    if (readFile("/usr/bin/ldd").includes("musl")) return true
  } catch {
    // ignore
  }
  return false
}

export function platformBinaries(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl?: boolean,
): string[] {
  if (platform === "win32" && arch === "x64") return ["carto.win32-x64-msvc.node"]
  if (platform === "win32" && arch === "arm64") return ["carto.win32-arm64-msvc.node"]
  if (platform === "linux" && arch === "x64") {
    return (musl ?? isMuslLinux({ platform, arch }))
      ? ["carto.linux-x64-musl.node", "carto.linux-x64-gnu.node"]
      : ["carto.linux-x64-gnu.node"]
  }
  if (platform === "linux" && arch === "arm64") {
    return (musl ?? isMuslLinux({ platform, arch }))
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
  const addCandidate = (candidate: string) => {
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  for (const binary of binaries) {
    addCandidate(join(dir, "..", "native", binary))
    addCandidate(join(dir, "native", binary))
  }
  addCandidate(join(dir, "..", "native", "carto.node"))
  addCandidate(join(dir, "native", "carto.node"))
  const loadErrors: string[] = []
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return require(candidate) as CartoNative
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        loadErrors.push(`${candidate}: ${message}`)
      }
    }
  }
  const hasRustSource = existsSync(join(dir, "..", "Cargo.toml"))
  if (!hasRustSource) {
    const manifest = JSON.parse(readFileSync(join(dir, "..", "package.json"), "utf8"))
    for (const binary of binaries) {
      const name = "@ninelel/opencode-carto-" + binary.slice(6, -5)
      if (manifest.optionalDependencies?.[name] !== manifest.version) continue
      try {
        if (require(name + "/package.json").version !== manifest.version) throw Error("native version mismatch")
        return require(name) as CartoNative
      } catch (error) {
        loadErrors.push(name + ": " + String(error))
      }
    }
  }
  const recovery = hasRustSource
    ? 'Run "bun run build:native" to compile carto-napi from source.'
    : "Reinstall with optional dependencies enabled (npm install --include=optional). Upgrade to the latest opencode-carto release, build from source (https://github.com/NineLEL/opencode-carto), or pin opencode-carto@4.0.0 for pure-JS fallback."
  const libc = process.platform === "linux" ? (isMuslLinux() ? " (musl)" : " (gnu)") : ""
  const errorDetail = loadErrors.length ? `; load errors: ${loadErrors.join(" | ")}` : ""
  throw new Error(
    `Missing native Rust addon for ${process.platform}/${process.arch}${libc} (checked: ${candidates.join(", ")}${errorDetail}). ${recovery}`,
  )
}

export const native: CartoNative = loadNative()

export function hasBatchNative(addon: CartoNative = native): boolean {
  return typeof addon.parseFilesSlimBatch === "function" && typeof addon.getCachedGraph === "function"
}

export function hasFastDiskNative(addon: CartoNative = native): boolean {
  return (
    typeof addon.readAndParseSlimBatch === "function" &&
    typeof addon.touchCachedBatch === "function" &&
    typeof addon.analyzeCachedById === "function" &&
    typeof addon.getCachedGraph === "function"
  )
}
