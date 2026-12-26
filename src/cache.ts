import { randomBytes } from "node:crypto"
import { lstat, open, realpath, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { native } from "./native"

export interface CachedFile {
  ctimeMs?: number
  mtimeMs: number
  size: number
  hash: string
  content: string
  truncated: boolean
  binary: boolean
}

export interface FileStamp {
  readLimit?: number
  relPath: string
  absPath: string
  mtimeMs: number
  size: number
  hash: string
}

export interface StampSnapshot {
  scope?: string
  complete?: boolean
  id: string
  base: string
  files: Map<string, FileStamp>
  createdAt: number
}

export interface PathSnapshot {
  entries?: string
  eligible?: string
  dirPath?: string
  ctimeMs?: number
  mtimeMs: number
  size: number
}

interface NegativeEntry {
  snapshots: Map<string, PathSnapshot>
  createdAt: number
}

export const PERSISTENT_CACHE_VERSION = 2
const MAX_PERSISTENT_BYTES = 512 * 1024

export interface PersistedDecl {
  line: number
  kind: string
  name: string
  exported: boolean
}

export interface PersistedImport {
  specifier: string
  line: number
  reexport?: boolean
  aliases?: string[]
}

export interface PersistedFileEntry {
  mtimeMs: number
  size: number
  hash: string
  truncated: boolean
  binary: boolean
  updatedAt: number
  decls: PersistedDecl[]
  imports: PersistedImport[]
}

export function hashContent(content: string): string {
  return native.hashContent(content)
}

export class LruFileCache {
  private map = new Map<string, CachedFile>()
  private maxEntries = 256

  configure(maxEntries: number) {
    this.maxEntries = Math.min(512, Math.max(1, maxEntries))
    this.trim()
  }

  get(key: string, mtimeMs: number, size: number, ctimeMs?: number): CachedFile | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (hit.mtimeMs !== mtimeMs || hit.size !== size || (ctimeMs !== undefined && hit.ctimeMs !== ctimeMs)) {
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

  delete(key: string) {
    this.map.delete(key)
  }

  clear() {
    this.map.clear()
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

export class StampStore {
  private files = new Map<string, { base: string; stamp: FileStamp }>()
  private snapshots = new Map<string, StampSnapshot>()
  private maxFiles = 512
  private maxSnapshots = 64

  recordFile(base: string, stamp: FileStamp) {
    if (this.files.has(stamp.absPath)) this.files.delete(stamp.absPath)
    this.files.set(stamp.absPath, { base, stamp })
    while (this.files.size > this.maxFiles) {
      const oldest = this.files.keys().next().value
      if (oldest !== undefined) this.files.delete(oldest)
    }
  }

  getFilesForScope(base: string, scopePath: string): FileStamp[] {
    const out: FileStamp[] = []
    for (const entry of this.files.values()) {
      if (entry.base !== base) continue
      const rel = entry.stamp.relPath
      if (!scopePath || rel === scopePath || rel.startsWith(scopePath + "/")) {
        out.push(entry.stamp)
      }
    }
    return out
  }

  invalidateFile(absPath: string) {
    this.files.delete(absPath)
  }

  saveSnapshot(base: string, files: Map<string, FileStamp>, scope?: string, complete = false): string {
    const ordered = [...files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
    const id = native.computeStampId(
      base,
      scope ?? null,
      complete,
      ordered.map((f) => ({ relPath: f.relPath, mtimeMs: f.mtimeMs, size: f.size, hash: f.hash })),
    )
    const snapshot: StampSnapshot = {
      scope,
      complete,
      id,
      base,
      files: new Map(ordered.map((f) => [f.relPath, f])),
      createdAt: Date.now(),
    }
    if (this.snapshots.has(id)) this.snapshots.delete(id)
    this.snapshots.set(id, snapshot)
    let retained = 0
    for (const snap of this.snapshots.values()) retained += snap.files.size
    while (this.snapshots.size > this.maxSnapshots || (retained > 50000 && this.snapshots.size > 1)) {
      const oldest = this.snapshots.keys().next().value
      if (oldest !== undefined) {
        retained -= this.snapshots.get(oldest)!.files.size
        this.snapshots.delete(oldest)
      }
    }
    return id
  }

  getSnapshot(id: string, base: string): StampSnapshot | undefined {
    const hit = this.snapshots.get(id)
    if (!hit || hit.base !== base) return undefined
    this.snapshots.delete(id)
    this.snapshots.set(id, hit)
    return hit
  }

  clear() {
    this.files.clear()
    this.snapshots.clear()
  }
}

export class NegativeSpaceLedger {
  private noMatches = new Map<string, NegativeEntry>()
  private corridors = new Map<string, NegativeEntry>()
  private maxEntries = 256

  configure(maxEntries: number) {
    this.maxEntries = Math.min(512, Math.max(1, maxEntries))
    this.trim(this.noMatches)
    this.trim(this.corridors)
  }

  setNoMatch(key: string, snapshots: Map<string, PathSnapshot>) {
    if (this.noMatches.has(key)) this.noMatches.delete(key)
    this.noMatches.set(key, { snapshots: new Map(snapshots), createdAt: Date.now() })
    this.trim(this.noMatches)
  }

  async checkNoMatch(
    key: string,
    signal: AbortSignal,
    allow: (action: "glob" | "read", path: string) => Promise<void>,
  ): Promise<boolean> {
    return this.checkEntry(this.noMatches, key, signal, allow)
  }

  setCorridor(key: string, snapshots: Map<string, PathSnapshot>) {
    if (this.corridors.has(key)) this.corridors.delete(key)
    this.corridors.set(key, { snapshots: new Map(snapshots), createdAt: Date.now() })
    this.trim(this.corridors)
  }

  async checkCorridor(
    key: string,
    signal: AbortSignal,
    allow: (action: "glob" | "read", path: string) => Promise<void>,
  ): Promise<boolean> {
    return this.checkEntry(this.corridors, key, signal, allow)
  }

  invalidatePath(absPath: string) {
    const parent = dirname(absPath)
    for (const store of [this.noMatches, this.corridors]) {
      for (const [key, entry] of store.entries()) {
        if (entry.snapshots.has(absPath) || entry.snapshots.has(parent)) {
          store.delete(key)
        }
      }
    }
  }

  clear() {
    this.noMatches.clear()
    this.corridors.clear()
  }

  private async checkEntry(
    store: Map<string, NegativeEntry>,
    key: string,
    signal: AbortSignal,
    allow: (action: "glob" | "read", path: string) => Promise<void>,
  ): Promise<boolean> {
    const entry = store.get(key)
    if (!entry) return false
    for (const [absPath, snap] of entry.snapshots.entries()) {
      signal.throwIfAborted()
      await allow("glob", absPath)
      const stat = await lstat(absPath).catch(() => undefined)
      if (stat?.isFile()) await allow("read", absPath)
      if (snap.mtimeMs === -1) {
        if (stat) {
          store.delete(key)
          return false
        }
      } else if (
        !stat ||
        stat.isSymbolicLink() ||
        stat.mtimeMs !== snap.mtimeMs ||
        stat.size !== snap.size ||
        (snap.ctimeMs !== undefined && stat.ctimeMs !== snap.ctimeMs)
      ) {
        store.delete(key)
        return false
      }
    }
    store.delete(key)
    store.set(key, entry)
    return true
  }

  private trim(store: Map<string, NegativeEntry>) {
    while (store.size > this.maxEntries) {
      const oldest = store.keys().next().value
      if (oldest !== undefined) store.delete(oldest)
    }
  }
}

export const sessionFileCache = new LruFileCache()
export const sessionStampStore = new StampStore()
export const sessionNegativeLedger = new NegativeSpaceLedger()

const defaults = { sessionFileCache, sessionStampStore, sessionNegativeLedger }
const sessions = new Map<string, typeof defaults>()
export function cachesFor(base: string, session?: string) {
  if (!session) return defaults
  const key = `${base}\0${session}`
  const state = sessions.get(key) ?? {
    sessionFileCache: new LruFileCache(),
    sessionStampStore: new StampStore(),
    sessionNegativeLedger: new NegativeSpaceLedger(),
  }
  sessions.delete(key)
  sessions.set(key, state)
  while (sessions.size > 16) sessions.delete(sessions.keys().next().value!)
  return state
}

export function resolveCacheFile(base: string, cacheDir?: string): string {
  return cacheDir ? join(cacheDir, "carto-cache.json") : join(base, ".carto-cache.json")
}

export async function loadPersistentCache(
  base: string,
  maxAgeMs: number,
  maxEntries: number,
  signal: AbortSignal,
  cacheDir?: string,
): Promise<Map<string, PersistedFileEntry>> {
  const empty = new Map<string, PersistedFileEntry>()
  const file = resolveCacheFile(base, cacheDir)
  try {
    signal.throwIfAborted()
    const dir = dirname(file)
    const dirStat = await lstat(dir).catch(() => undefined)
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return empty
    if ((await realpath(dir)) !== dir) return empty
    const stat = await lstat(file).catch(() => undefined)
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_PERSISTENT_BYTES) return empty
    if ((await realpath(file)) !== file) return empty
    const handle = await open(file, "r")
    const buf = Buffer.alloc(MAX_PERSISTENT_BYTES + 1)
    let bytesRead = 0
    try {
      const res = await handle.read(buf, 0, MAX_PERSISTENT_BYTES + 1, 0)
      bytesRead = res.bytesRead
    } finally {
      await handle.close()
    }
    if (bytesRead > MAX_PERSISTENT_BYTES) return empty
    const entries = native.parsePersistentCache(buf.toString("utf8", 0, bytesRead), maxAgeMs, maxEntries, Date.now())
    return new Map(entries)
  } catch {
    signal.throwIfAborted()
    return empty
  }
}

export async function savePersistentCache(
  base: string,
  entries: Map<string, PersistedFileEntry>,
  maxAgeMs: number,
  maxEntries: number,
  signal: AbortSignal,
  cacheDir?: string,
): Promise<void> {
  if (signal.aborted) return
  const file = resolveCacheFile(base, cacheDir)
  const dir = dirname(file)
  let tmpPath = ""
  try {
    const dirStat = await lstat(dir).catch(() => undefined)
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return
    if ((await realpath(dir)) !== dir) return
    const existing = await lstat(file).catch(() => undefined)
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) return
    if (existing && (await realpath(file)) !== file) return
    const now = Date.now()
    const payload = native.serializePersistentCache(
      [...entries.entries()],
      maxAgeMs,
      maxEntries,
      now,
      MAX_PERSISTENT_BYTES,
    )
    if (!payload) return
    tmpPath = join(dir, `.carto-cache.${process.pid}.${now}.${randomBytes(4).toString("hex")}.tmp`)
    const handle = await open(tmpPath, "wx", 0o600)
    try {
      await handle.writeFile(payload, "utf8")
    } finally {
      await handle.close()
    }
    if (signal.aborted) {
      await unlink(tmpPath).catch(() => {})
      return
    }
    await rename(tmpPath, file)
    tmpPath = ""
  } catch {
    if (tmpPath) await unlink(tmpPath).catch(() => {})
  }
}
