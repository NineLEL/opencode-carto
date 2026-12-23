import type { Query } from "./map"
import { cachedRefsFor, type GraphFile } from "./graph"
import type { CursorMeta } from "./budget"
import { native } from "./native"

export function guidance(mode: unknown): string {
  return native.guidance(typeof mode === "string" ? mode : null)
}

export function prepareQuery(input: Query, meta?: CursorMeta): Query {
  return native.prepareQuery(input, meta ?? null) ?? input
}

export function needsSymbol(input: Query): boolean {
  return native.needsSymbol(input)
}

export function interpret(input: Query): Query {
  return native.interpret(input) ?? input
}

export function ambiguity(files: GraphFile[], input: Query): string | undefined {
  const refs = cachedRefsFor(files)
  if (refs) {
    const fast = native.ambiguityCached(refs, input)
    if (fast !== undefined) return fast ?? undefined
  }
  return native.ambiguity(files, input) ?? undefined
}

export function nextStep(stop: string, intent?: string): string | undefined {
  return native.nextStep(stop, intent ?? null) ?? undefined
}
