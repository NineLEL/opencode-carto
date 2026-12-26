import { lstat, open, realpath } from "node:fs/promises"
import { dirname, join, relative, isAbsolute } from "node:path"
import { normalizePosix } from "./glob"
import { native } from "./native"

export interface TsPaths {
  baseUrl: string
  paths: { pattern: string; targets: string[] }[]
}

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
  const stat = await lstat(file).catch(() => undefined)
  if (!stat?.isFile() || stat.isSymbolicLink()) return undefined
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if ((await realpath(file)) !== file) return undefined
    const handle = await open(file, "r")
    const buf = Buffer.alloc(131072)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0).finally(() => handle.close())
    const parsed = native.parseTsConfig(buf.toString("utf8", 0, bytesRead))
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
): Promise<string | undefined> {
  const rel = normalizePosix(relative(base, absCandidate))
  if (!rel || isAbsolute(rel) || rel.startsWith("..") || rel.includes("/../")) return undefined
  await allow("glob", absCandidate)
  if (confirmed?.has(absCandidate)) return rel
  const stat = await lstat(absCandidate).catch(() => undefined)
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
): Promise<string | undefined> {
  signal.throwIfAborted()
  const candidates: string[] = []
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = dirname(join(base, fromFile))
    candidates.push(join(dir, specifier))
    // Support TS ESM ".js" -> ".ts" mapping
    if (/\.[cm]?js$/i.test(specifier)) {
      const bare = specifier.replace(/\.[cm]?js$/i, "")
      if (specifier.endsWith(".mjs")) candidates.push(join(dir, bare + ".mts"))
      if (specifier.endsWith(".cjs")) candidates.push(join(dir, bare + ".cts"))
      candidates.push(join(dir, bare + ".ts"), join(dir, bare + ".tsx"))
    }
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
    for (const ext of PROBE_EXTS) {
      const hit = await probeFile(base, abs + ext, allow, confirmed)
      if (hit) return hit
    }
    for (const idx of INDEX_FILES) {
      const hit = await probeFile(base, join(abs, idx), allow, confirmed)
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
  const stat = await lstat(file).catch(() => undefined)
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
  const stat = await lstat(file).catch(() => undefined)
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

export function stemName(relPath: string): string {
  return native.stemName(relPath)
}

export function isCompanionFile(targetFile: string, candidateFile: string): boolean {
  return native.isCompanionFile(targetFile, candidateFile)
}
