import type { Query } from "./map"
import { cachedRefsFor, type GraphFile } from "./graph"
import type { CursorMeta } from "./budget"
import { native } from "./native"

export function guidance(mode: unknown): string {
  return native.guidance(typeof mode === "string" ? mode : null)
}

export function prepareQuery(input: Query, meta?: CursorMeta): Query {
  // Restore the same normalized intent on explicit as well as query-only resumes.
  if (input.intent === "path" || input.intent === "module-path" || input.intent === "cycles") {
    const parsed = interpret({ query: input.query })
    if (parsed.intent === input.intent && (!input.to || !parsed.to || input.to === parsed.to)) {
      input = { ...parsed, ...input, query: parsed.query }
    } else if (input.intent === "path" && parsed.intent === "callers" && (!input.to || input.to === parsed.query)) {
      // A caller question supplies a destination only. Preserve every incoming
      // site rather than guessing which caller the user meant as the source.
      input = {
        ...input,
        intent: "callers",
        query: parsed.query,
        match: input.match ?? "exact",
        targetFile: input.toFile ?? input.targetFile,
      }
    } else if (input.intent === "module-path") {
      const pair = /^\s*(?:from\s+)?(\S+)\s*(?:→|->|\s+to\s+)\s*(\S+)\s*$/i.exec(input.query)
      if (pair && !input.to && !input.toFile) input = { ...input, query: pair[1], toFile: pair[2] }
    }
  }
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
    if (fast.hit) return fast.message ?? undefined
  }
  return native.ambiguity(files, input) ?? undefined
}

export function nextStep(stop: string, intent?: string): string | undefined {
  return native.nextStep(stop, intent ?? null) ?? undefined
}
