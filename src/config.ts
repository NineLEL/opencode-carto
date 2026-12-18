import { lstat, open, realpath } from "node:fs/promises"
import { join } from "node:path"
import { PRESETS, type BudgetPreset } from "./budget"

export interface CartoConfig {
  preset?: BudgetPreset
  preferredDirs?: string[]
  exclude?: string[]
  entryPoints?: string[]
  languages?: string[]
  cache?: {
    enabled?: boolean
    maxEntries?: number
  }
}

export interface CachedFile {
  mtimeMs: number
  size: number
  content: string
  truncated: boolean
  binary: boolean
}

type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const sanitizeStrings = (arr: unknown, maxLen = 64): string[] =>
  Array.isArray(arr)
    ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= maxLen).slice(0, 16)
    : []

export async function loadCartoConfig(
  base: string,
  authorize: Authorize,
  signal: AbortSignal,
): Promise<CartoConfig> {
  const file = join(base, ".carto.json")
  const stat = await lstat(file).catch(() => undefined)
  if (!stat?.isFile() || stat.isSymbolicLink()) return {}
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if (await realpath(file) !== file) return {}
    const handle = await open(file, "r")
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buf, 0, 8192, 0).finally(() => handle.close())
    const parsed = JSON.parse(buf.toString("utf8", 0, bytesRead)) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return {}
    const presetRaw = parsed.preset
    const preset = typeof presetRaw === "string" && presetRaw in PRESETS ? (presetRaw as BudgetPreset) : undefined
    const cacheRaw = parsed.cache && typeof parsed.cache === "object" ? (parsed.cache as Record<string, unknown>) : undefined
    const maxEntries = typeof cacheRaw?.maxEntries === "number" && Number.isInteger(cacheRaw.maxEntries)
      ? Math.min(512, Math.max(1, cacheRaw.maxEntries))
      : 256
    return {
      preset,
      preferredDirs: sanitizeStrings(parsed.preferredDirs, 64),
      exclude: sanitizeStrings(parsed.exclude, 120),
      entryPoints: sanitizeStrings(parsed.entryPoints, 64),
      languages: sanitizeStrings(parsed.languages, 12),
      cache: {
        enabled: cacheRaw?.enabled !== false,
        maxEntries,
      },
    }
  } catch {
    signal.throwIfAborted()
    return {}
  }
}

export class LruFileCache {
  private map = new Map<string, CachedFile>()
  private maxEntries = 256

  configure(maxEntries: number) {
    this.maxEntries = Math.min(512, Math.max(1, maxEntries))
    this.trim()
  }

  get(key: string, mtimeMs: number, size: number): CachedFile | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (hit.mtimeMs !== mtimeMs || hit.size !== size) {
      this.map.delete(key)
      return undefined
    }
    this.map.delete(key)
    this.map.set(key, hit)
    return hit
  }

  set(key: string, value: CachedFile) {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, value)
    this.trim()
  }

  get size() {
    return this.map.size
  }

  private trim() {
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
  }
}

export const sessionFileCache = new LruFileCache()
