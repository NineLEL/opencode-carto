import { lstat, open, realpath } from "node:fs/promises"
import { join } from "node:path"
import { PRESETS, type BudgetPreset } from "./budget"

export { LruFileCache, sessionFileCache, type CachedFile } from "./cache"

export interface CartoConfig {
  preset?: BudgetPreset
  preferredDirs?: string[]
  exclude?: string[]
  entryPoints?: string[]
  languages?: string[]
  cache?: {
    enabled?: boolean
    maxEntries?: number
    persistent?: boolean
    maxAgeMs?: number
  }
}

type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const sanitizeStrings = (arr: unknown, maxLen = 64): string[] =>
  Array.isArray(arr)
    ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= maxLen).slice(0, 16)
    : []

export async function loadCartoConfig(base: string, authorize: Authorize, signal: AbortSignal): Promise<CartoConfig> {
  const file = join(base, ".carto.json")
  await authorize("glob", file)
  const stat = await lstat(file).catch(() => undefined)
  if (!stat?.isFile() || stat.isSymbolicLink()) return {}
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if ((await realpath(file)) !== file) return {}
    const handle = await open(file, "r")
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buf, 0, 8192, 0).finally(() => handle.close())
    const parsed = JSON.parse(buf.toString("utf8", 0, bytesRead)) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return {}
    const presetRaw = parsed.preset
    const preset =
      typeof presetRaw === "string" && (presetRaw === "auto" || Object.hasOwn(PRESETS, presetRaw))
        ? (presetRaw as BudgetPreset)
        : undefined
    const cacheRaw =
      parsed.cache && typeof parsed.cache === "object" ? (parsed.cache as Record<string, unknown>) : undefined
    const maxEntries =
      typeof cacheRaw?.maxEntries === "number" && Number.isInteger(cacheRaw.maxEntries)
        ? Math.min(512, Math.max(1, cacheRaw.maxEntries))
        : 256
    const maxAgeMs =
      typeof cacheRaw?.maxAgeMs === "number" && Number.isInteger(cacheRaw.maxAgeMs)
        ? Math.min(604_800_000, Math.max(1000, cacheRaw.maxAgeMs))
        : 86_400_000
    return {
      preset,
      preferredDirs: sanitizeStrings(parsed.preferredDirs, 64),
      exclude: sanitizeStrings(parsed.exclude, 120),
      entryPoints: sanitizeStrings(parsed.entryPoints, 64),
      languages: sanitizeStrings(parsed.languages, 12),
      cache: {
        enabled: cacheRaw?.enabled !== false,
        maxEntries,
        persistent: cacheRaw?.persistent === true,
        maxAgeMs,
      },
    }
  } catch {
    signal.throwIfAborted()
    return {}
  }
}
