import type { GraphFile, GraphHit } from "./graph"
import { native } from "./native"
import { httpHits } from "./http"

type Binding = {
  alias?: string
  source?: string
  name?: string
  factory?: string
  new?: string
  method?: string
  base?: string
}
export type Site = {
  line: number
  col: number
  recv: string
  method: string
  verb?: string
  base?: string | null
  url?: string | null
  child?: string
  handler?: boolean
  port?: number
  host?: string
}
export type Facts = {
  bindings: Record<string, Binding>
  exports: Record<string, string>
  lines: Record<string, number>
  calls: Site[]
}
export type BindingRef = { file: string; id: string; value?: Binding }
export type Resolve = (file: string, id: string) => BindingRef | undefined

export const relationshipIntent = (intent?: string) => intent === "routes" || intent === "related"

export function relationshipHits(
  windows: Map<string, string>,
  graph: GraphFile[],
  matches: (s: string) => boolean,
  targetFile?: string,
): GraphHit[] {
  const files = new Map<string, Facts>()
  const imports = new Map(graph.map((f) => [f.file, new Map(f.imports.map((i) => [i.specifier, i.target]))]))
  for (const [file, text] of windows) {
    const facts = native.relationshipFacts(file, text)
    if (facts) files.set(file, facts)
  }
  // Follow immutable aliases and authorized imports, bounded even on cycles.
  const resolve: Resolve = (file, id) => {
    for (let depth = 0; depth < 16; depth++) {
      const value = files.get(file)?.bindings[id]
      if (value?.alias) {
        id = value.alias
        continue
      }
      if (value?.source && value.name) {
        const to = imports.get(file)?.get(value.source)
        const names = to && files.get(to)?.exports
        if (to && names && Object.hasOwn(names, value.name)) {
          file = to
          id = names[value.name]
          continue
        }
      }
      return { file, id, value }
    }
  }
  return httpHits(files, resolve, matches, targetFile)
}
