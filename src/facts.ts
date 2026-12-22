import { createHash } from "node:crypto"
import type { GraphFile } from "./graph"

export type IndexStorage = { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> }
const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const maxBytes = 64 * 1024

// Host-owned direct-mapped cache. Collisions evict a slot, never match another
// path. Store only syntax facts; imports must be resolved again for each query.
export function factStore(storage: IndexStorage, root: string, signal: AbortSignal, maxAge: number, limit: number) {
  // v3 facts lack the constructor marker even when the source is unchanged.
  const identity = (file: string) => digest(`syntax-v4\0${root}\0${file}`)
  const slot = (id: string) => `graph/v1/${parseInt(id.slice(0, 8), 16) % Math.min(512, limit)}`
  return {
    async read(file: string, content: string): Promise<GraphFile | undefined> {
      signal.throwIfAborted()
      try {
        const id = identity(file),
          raw = await storage.get(slot(id))
        signal.throwIfAborted()
        if (typeof raw !== "string" || raw.length > maxBytes) return
        const data = JSON.parse(raw)
        if (
          data.id !== id ||
          !Number.isFinite(data.time) ||
          data.time > Date.now() ||
          Date.now() - data.time > maxAge ||
          data.hash !== digest(content) ||
          data.graph?.file !== file ||
          data.checksum !== digest(JSON.stringify(data.graph))
        )
          return
        const g = data.graph as GraphFile
        if (!Array.isArray(g.symbols) || !Array.isArray(g.calls) || !Array.isArray(g.imports)) return
        if (
          !g.symbols.every((s) => typeof s.name === "string" && Number.isInteger(s.line)) ||
          !g.calls.every(
            (c) => typeof c.name === "string" && typeof c.owner === "string" && Number.isInteger(c.line),
          ) ||
          !g.imports.every((i) => typeof i.specifier === "string" && !i.target && Number.isInteger(i.line))
        )
          return
        return g
      } catch {
        signal.throwIfAborted()
        return
      }
    },
    async write(file: string, content: string, graph: GraphFile) {
      signal.throwIfAborted()
      const id = identity(file)
      const data = JSON.stringify({
        id,
        time: Date.now(),
        hash: digest(content),
        graph,
        checksum: digest(JSON.stringify(graph)),
      })
      if (Buffer.byteLength(data) > maxBytes) return
      try {
        await storage.set(slot(id), data)
      } catch {
        signal.throwIfAborted()
      }
    },
  }
}
