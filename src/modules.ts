import type { GraphFile, GraphHit } from "./graph"
import { native } from "./native"

export function shortest<T>(
  roots: string[],
  edges: (key: string) => T[],
  dest: (edge: T) => string,
  goal: (key: string) => boolean,
  depth: number,
): T[] {
  const seen = new Set(roots)
  const prev = new Map<string, { key: string; edge: T }>()
  let frontier = roots
  for (let hop = 0; hop < depth && frontier.length; hop++) {
    const next: string[] = []
    for (const key of frontier)
      for (const edge of edges(key)) {
        const end = dest(edge)
        if (seen.has(end)) continue
        seen.add(end)
        prev.set(end, { key, edge })
        if (goal(end)) {
          const path: T[] = []
          for (let link = prev.get(end); link; link = prev.get(link.key)) path.push(link.edge)
          return path.reverse()
        }
        next.push(end)
      }
    frontier = next
  }
  return []
}

export function moduleReport(
  files: GraphFile[],
  intent: "module-path" | "modules" | "diagram" | "boundaries" | "health" | "unused-exports",
  matches: (s: string) => boolean,
  all: boolean,
  depth: number,
  targetFile?: string,
  to?: string,
): GraphHit[] {
  return native.moduleReport(files, intent, matches, all, depth, targetFile ?? null, to ?? null)
}
