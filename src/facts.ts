import type { GraphFile } from "./graph"
import { native } from "./native"

export type IndexStorage = { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> }

// Host-owned direct-mapped cache. Collisions evict a slot, never match another
// path. Store only syntax facts; imports must be resolved again for each query.
export function factStore(storage: IndexStorage, root: string, signal: AbortSignal, maxAge: number, limit: number) {
  const identity = (file: string) => native.factIdentity(root, file)
  const slot = (id: string) => native.factSlot(id, limit)
  return {
    async read(file: string, content: string): Promise<GraphFile | undefined> {
      signal.throwIfAborted()
      try {
        const id = identity(file),
          raw = await storage.get(slot(id))
        signal.throwIfAborted()
        if (typeof raw !== "string") return
        return native.validateFactPayload(raw, id, file, content, Date.now(), maxAge) ?? undefined
      } catch {
        signal.throwIfAborted()
        return
      }
    },
    async write(file: string, content: string, graph: GraphFile) {
      signal.throwIfAborted()
      const id = identity(file)
      const data = native.encodeFactPayload(id, content, graph, Date.now())
      if (!data) return
      try {
        await storage.set(slot(id), data)
      } catch {
        signal.throwIfAborted()
      }
    },
  }
}
