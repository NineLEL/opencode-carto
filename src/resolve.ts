import { lstat, open, realpath } from "node:fs/promises"
import { dirname, join, relative, isAbsolute } from "node:path"
import { normalizePosix } from "./glob"

export interface TsPaths {
  baseUrl: string
  paths: { pattern: string; targets: string[] }[]
}

const PROBE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]
const INDEX_FILES = ["/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mts", "/index.mjs"]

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
    const text = buf
      .toString("utf8", 0, bytesRead)
      .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (token) => (token.startsWith('"') ? token : ""))
      .replace(/,\s*([}\]])/g, "$1")
    const parsed = JSON.parse(text) as {
      extends?: string
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }
    }
    const co = parsed?.compilerOptions
    if (!co?.paths && typeof parsed?.extends === "string" && /^\.{1,2}[/\\]/.test(parsed.extends)) {
      const parent = join(dirname(file), parsed.extends + (parsed.extends.endsWith(".json") ? "" : ".json"))
      return loadTsPaths(base, authorize, signal, root, parent, depth + 1)
    }
    if (!co?.paths && !co?.baseUrl) return undefined
    const baseUrl = normalizePosix(co.baseUrl ?? ".")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "")
    const paths = Object.entries(co.paths ?? {})
      .slice(0, 64)
      .map(([pattern, targets]) => ({
        pattern,
        targets: Array.isArray(targets) ? targets.filter((t) => typeof t === "string").slice(0, 8) : [],
      }))
    paths.sort(
      (a, b) =>
        Number(a.pattern.includes("*")) - Number(b.pattern.includes("*")) ||
        b.pattern.split("*")[0].length - a.pattern.split("*")[0].length,
    )
    if (co.baseUrl) paths.push({ pattern: "*", targets: ["*"] })
    return { baseUrl: join(relative(base, dirname(file)), baseUrl), paths }
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

async function probeFile(base: string, absCandidate: string, allow: Authorize): Promise<string | undefined> {
  const rel = normalizePosix(relative(base, absCandidate))
  if (!rel || isAbsolute(rel) || rel.startsWith("..") || rel.includes("/../")) return undefined
  await allow("glob", absCandidate)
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
      const hit = await probeFile(base, abs + ext, allow)
      if (hit) return hit
    }
    for (const idx of INDEX_FILES) {
      const hit = await probeFile(base, join(abs, idx), allow)
      if (hit) return hit
    }
  }
  return undefined
}

export function stemName(relPath: string): string {
  const slash = relPath.lastIndexOf("/")
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath
  return base
    .replace(/\.(?:test|spec|stories|types|d|min|generated)\.[^.]+$/i, "")
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
}

export function isCompanionFile(targetFile: string, candidateFile: string): boolean {
  if (targetFile === candidateFile) return false
  return stemName(targetFile) === stemName(candidateFile) && stemName(targetFile).length > 0
}
