import type { GraphFile, GraphHit } from "./graph"
import { native } from "./native"

export const semanticIntents = ["definitions", "usages", "hierarchy", "implementations", "flow"] as const
type Mode = (typeof semanticIntents)[number]

export function semanticReport(
  windows: Map<string, string>,
  files: GraphFile[],
  mode: Mode,
  matches: (name: string) => boolean,
  depth: number,
  signal: AbortSignal,
  targetFile?: string,
  expression?: string,
  exportedOnly = false,
  kinds?: Set<string>,
): GraphHit[] {
  signal.throwIfAborted()
  if (typeof native.semanticReportEdges !== "function") return []
  const edges: [string, string, string][] = []
  for (const f of files) {
    for (const imp of f.imports) {
      if (imp.target) edges.push([f.file, imp.specifier, imp.target])
    }
  }
  return native.semanticReportEdges(
    [...windows.entries()],
    edges,
    mode,
    matches,
    depth,
    targetFile ?? null,
    expression ?? null,
    exportedOnly,
    kinds?.size ? [...kinds] : null,
  )
}
