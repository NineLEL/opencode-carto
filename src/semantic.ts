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
): GraphHit[] {
  signal.throwIfAborted()
  return native.semanticReport(
    [...windows.entries()],
    files,
    mode,
    matches,
    depth,
    targetFile ?? null,
    expression ?? null,
  )
}
