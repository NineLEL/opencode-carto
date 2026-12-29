import { lstatSync } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { basename, dirname, join, relative, isAbsolute } from "node:path"
import { normalizePosix } from "./glob"
import { native, type NativeParsedCargoToml } from "./native"

export type VerifiedDirs = ReadonlyMap<string, ReadonlyMap<string, "file" | "dir">>

export interface TsPaths {
  baseUrl: string
  paths: { pattern: string; targets: string[] }[]
}

const tsConfigCache = new Map<
  string,
  { mtimeMs: number; size: number; ctimeMs: number; parsed: ReturnType<typeof native.parseTsConfig> }
>()
const cargoTomlCache = new Map<
  string,
  { mtimeMs: number; size: number; ctimeMs: number; parsed: NativeParsedCargoToml | null }
>()

const PROBE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]
const INDEX_FILES = ["/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mts", "/index.mjs"]
const LUAU_PROBE_EXTS = ["", ".luau", ".lua"]
const LUAU_INDEX_FILES = [
  "/init.luau",
  "/init.lua",
  "/init.server.luau",
  "/init.client.luau",
  "/init.server.lua",
  "/init.client.lua",
]
const GD_PROBE_EXTS = ["", ".gd"]

type Authorize = (action: "glob" | "read", path: string) => Promise<void>

export async function loadTsPaths(
  base: string,
  authorize: Authorize,
  signal: AbortSignal,
  root = base,
  file = join(base, "tsconfig.json"),
  depth = 0,
): Promise<TsPaths | undefined> {
  const rel = relative(root, file)
  if (depth > 8 || isAbsolute(rel) || rel.startsWith("..")) return
  await authorize("glob", file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink()) return undefined
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    const cached = tsConfigCache.get(file)
    let parsed: ReturnType<typeof native.parseTsConfig>
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
      parsed = cached.parsed
    } else {
      if ((await realpath(file)) !== file) return undefined
      const handle = await open(file, "r")
      const buf = Buffer.alloc(131072)
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0).finally(() => handle.close())
      parsed = native.parseTsConfig(buf.toString("utf8", 0, bytesRead))
      tsConfigCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, parsed })
      while (tsConfigCache.size > 128) tsConfigCache.delete(tsConfigCache.keys().next().value!)
    }
    if (!parsed) return undefined
    if (parsed.extendsRel) {
      const parent = join(dirname(file), parsed.extendsRel)
      return loadTsPaths(base, authorize, signal, root, parent, depth + 1)
    }
    if (parsed.baseUrl === undefined || !parsed.paths) return undefined
    return { baseUrl: join(relative(base, dirname(file)), parsed.baseUrl), paths: parsed.paths }
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

async function probeFile(
  base: string,
  absCandidate: string,
  allow: Authorize,
  confirmed?: ReadonlySet<string>,
  verifiedDirs?: VerifiedDirs,
): Promise<string | undefined> {
  const rel = normalizePosix(relative(base, absCandidate))
  if (!rel || isAbsolute(rel) || rel.startsWith("..") || rel.includes("/../")) return undefined
  await allow("glob", absCandidate)
  if (confirmed?.has(absCandidate)) return rel
  const dirEntries = verifiedDirs?.get(dirname(absCandidate))
  if (dirEntries) {
    return dirEntries.get(basename(absCandidate)) === "file" ? rel : undefined
  }
  const stat = lstatSync(absCandidate, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink()) return undefined
  const real = await realpath(absCandidate).catch(() => undefined)
  if (!real || real !== absCandidate) return undefined
  return rel
}

export async function resolveModule(
  base: string,
  fromFile: string,
  specifier: string,
  tsPaths: TsPaths | undefined,
  signal: AbortSignal,
  allow: Authorize,
  confirmed?: ReadonlySet<string>,
  verifiedDirs?: VerifiedDirs,
): Promise<string | undefined> {
  signal.throwIfAborted()
  const candidates: string[] = []
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = dirname(join(base, fromFile))
    candidates.push(join(dir, specifier))
  } else if (tsPaths) {
    for (const entry of tsPaths.paths) {
      const star = entry.pattern.indexOf("*")
      if (star >= 0) {
        const prefix = entry.pattern.slice(0, star)
        const suffix = entry.pattern.slice(star + 1)
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
          const matched = specifier.slice(prefix.length, specifier.length - suffix.length)
          for (const target of entry.targets) {
            const replaced = target.replace("*", matched)
            candidates.push(join(base, tsPaths.baseUrl, replaced))
          }
        }
      } else if (entry.pattern === specifier) {
        for (const target of entry.targets) {
          candidates.push(join(base, tsPaths.baseUrl, target))
        }
      }
    }
  }
  for (const abs of candidates) {
    const exact = await probeFile(base, abs, allow, confirmed, verifiedDirs)
    if (exact) return exact
    // Support TS ESM ".js" -> ".ts" mapping before probing suffixed or index paths.
    if (/\.[cm]?js$/i.test(abs)) {
      const bare = abs.replace(/\.[cm]?js$/i, "")
      const remaps: string[] = []
      if (abs.endsWith(".mjs")) remaps.push(bare + ".mts")
      if (abs.endsWith(".cjs")) remaps.push(bare + ".cts")
      remaps.push(bare + ".ts", bare + ".tsx")
      for (const remapped of remaps) {
        const hit = await probeFile(base, remapped, allow, confirmed, verifiedDirs)
        if (hit) return hit
      }
    }
    for (let i = 1; i < PROBE_EXTS.length; i++) {
      const hit = await probeFile(base, abs + PROBE_EXTS[i], allow, confirmed, verifiedDirs)
      if (hit) return hit
    }
    for (const idx of INDEX_FILES) {
      const hit = await probeFile(base, join(abs, idx), allow, confirmed, verifiedDirs)
      if (hit) return hit
    }
  }
  return undefined
}

export async function loadLuauRc(
  dir: string,
  authorize: Authorize,
  signal: AbortSignal,
  root: string,
): Promise<Map<string, string> | undefined> {
  const file = join(dir, ".luaurc")
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel.startsWith("..")) return undefined
  await authorize("glob", file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 65536) return undefined
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if ((await realpath(file)) !== file) return undefined
    const handle = await open(file, "r")
    const buf = Buffer.alloc(Math.min(stat.size, 65536))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0).finally(() => handle.close())
    const pairs = native.parseLuauRc(buf.toString("utf8", 0, bytesRead))
    return pairs.length ? new Map(pairs) : undefined
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

export async function loadRojoProject(
  dir: string,
  authorize: Authorize,
  signal: AbortSignal,
  root: string,
): Promise<[string, string][] | undefined> {
  const file = join(dir, "default.project.json")
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel.startsWith("..")) return undefined
  await authorize("glob", file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 131072) return undefined
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if ((await realpath(file)) !== file) return undefined
    const handle = await open(file, "r")
    const buf = Buffer.alloc(Math.min(stat.size, 131072))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0).finally(() => handle.close())
    const mounts = native.parseRojoProject(buf.toString("utf8", 0, bytesRead))
    return mounts.length ? mounts : undefined
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

export async function probeLuauCandidates(
  base: string,
  candidates: string[],
  signal: AbortSignal,
  allow: Authorize,
): Promise<string | undefined> {
  signal.throwIfAborted()
  for (const abs of candidates) {
    for (const ext of LUAU_PROBE_EXTS) {
      const hit = await probeFile(base, abs + ext, allow)
      if (hit) return hit
    }
    for (const idx of LUAU_INDEX_FILES) {
      const hit = await probeFile(base, join(abs, idx), allow)
      if (hit) return hit
    }
  }
  return undefined
}

export async function probeGdCandidates(
  base: string,
  candidates: string[],
  signal: AbortSignal,
  allow: Authorize,
): Promise<string | undefined> {
  signal.throwIfAborted()
  for (const abs of candidates) {
    for (const ext of GD_PROBE_EXTS) {
      const hit = await probeFile(base, abs + ext, allow)
      if (hit) return hit
    }
  }
  return undefined
}

export async function loadCargoToml(
  dir: string,
  authorize: Authorize,
  signal: AbortSignal,
  root: string,
): Promise<NativeParsedCargoToml | undefined> {
  if (typeof native.parseCargoToml !== "function") return undefined
  const file = join(dir, "Cargo.toml")
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel.startsWith("..")) return undefined
  await authorize("glob", file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 131072) return undefined
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    const cached = cargoTomlCache.get(file)
    let parsed: NativeParsedCargoToml | null
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
      parsed = cached.parsed
    } else {
      if ((await realpath(file)) !== file) return undefined
      const handle = await open(file, "r")
      const buf = Buffer.alloc(Math.min(stat.size, 131072))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0).finally(() => handle.close())
      parsed = native.parseCargoToml(buf.toString("utf8", 0, bytesRead))
      cargoTomlCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, parsed })
      while (cargoTomlCache.size > 128) cargoTomlCache.delete(cargoTomlCache.keys().next().value!)
    }
    return parsed ?? undefined
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

export async function probeRustCandidates(
  base: string,
  candidates: string[],
  signal: AbortSignal,
  allow: Authorize,
  confirmed?: ReadonlySet<string>,
  verifiedDirs?: VerifiedDirs,
): Promise<string | undefined> {
  signal.throwIfAborted()
  for (const abs of candidates) {
    if (abs.endsWith(".rs")) {
      const hit = await probeFile(base, abs, allow, confirmed, verifiedDirs)
      if (hit) return hit
      continue
    }
    const asFile = await probeFile(base, abs + ".rs", allow, confirmed, verifiedDirs)
    if (asFile) return asFile
    const asMod = await probeFile(base, join(abs, "mod.rs"), allow, confirmed, verifiedDirs)
    if (asMod) return asMod
  }
  return undefined
}

export function isCompanionFile(targetFile: string, candidateFile: string): boolean {
  return native.isCompanionFile(targetFile, candidateFile)
}
