import { lstatSync } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { join } from "node:path"
import type { BudgetPreset } from "./budget"
import { native } from "./native"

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

export async function loadCartoConfig(base: string, authorize: Authorize, signal: AbortSignal): Promise<CartoConfig> {
  const file = join(base, ".carto.json")
  await authorize("glob", file)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink()) return {}
  await authorize("read", file)
  try {
    signal.throwIfAborted()
    if ((await realpath(file)) !== file) return {}
    const handle = await open(file, "r")
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buf, 0, 8192, 0).finally(() => handle.close())
    return native.parseCartoConfig(buf.toString("utf8", 0, bytesRead))
  } catch {
    signal.throwIfAborted()
    return {}
  }
}
