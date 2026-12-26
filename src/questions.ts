import type { Query } from "./map"
import { cachedRefsFor, type GraphFile } from "./graph"
import type { CursorMeta } from "./budget"
import { native } from "./native"

export function guidance(mode: unknown): string {
  return native.guidance(typeof mode === "string" ? mode : null)
}

function stripEndpointToken(raw: string): string {
  return raw
    .trim()
    .replace(/^`|`$/g, "")
    .replace(/[?,.;:]+$/, "")
    .replace(/\(\)$/, "")
}

function sameModuleHint(explicit: string, parsed: string): boolean {
  const norm = (s: string) => s.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()
  const stem = (s: string) => s.replace(/\.[cm]?[jt]sx?$/i, "")
  const a = norm(explicit)
  const b = norm(parsed)
  return a === b || a.endsWith("/" + b) || b.endsWith("/" + a) || stem(a) === stem(b) || stem(a).endsWith("/" + stem(b))
}

export function prepareQuery(input: Query, meta?: CursorMeta): Query {
  // Restore the same normalized intent on explicit as well as query-only resumes.
  if (input.intent === "path" || input.intent === "module-path" || input.intent === "cycles") {
    const parsed = interpret({ query: input.query })
    if (parsed.intent === input.intent && (!input.to || !parsed.to || input.to === parsed.to)) {
      input = { ...parsed, ...input, query: parsed.query }
    } else if (
      input.intent === "path" &&
      (parsed.intent === "callers" || parsed.intent === "trace") &&
      (!input.to || input.to === parsed.query)
    ) {
      // A caller or trace question supplies a destination only. Preserve incoming
      // sites rather than guessing which caller the user meant as the source.
      input = {
        ...input,
        intent: parsed.intent,
        query: parsed.query,
        match: input.match ?? "exact",
        targetFile: input.toFile ?? input.targetFile,
      }
    } else if (input.intent === "path" || input.intent === "module-path") {
      const pair =
        /^\s*(?:(?:show\s+)?(?:the\s+)?(?:import\s+|module\s+)?path\s+)?(?:from\s+)?(\S+)\s*(?:→|->|\s+to\s+)\s*(\S+)\s*\??\s*$/i.exec(
          input.query,
        ) ??
        (input.intent === "module-path" ? /^\s*how\s+does\s+(\S+)\s+reach\s+(\S+)\s*\??\s*$/i.exec(input.query) : null)
      if (pair) {
        const from = stripEndpointToken(pair[1])
        const dest = stripEndpointToken(pair[2])
        if (input.intent === "module-path") {
          if ((!input.to || sameModuleHint(input.to, dest)) && (!input.toFile || sameModuleHint(input.toFile, dest))) {
            input = { ...input, query: from, ...(input.to || input.toFile ? {} : { toFile: dest }) }
          }
        } else if (!input.to || input.to === dest) {
          input = { ...input, query: from, to: input.to ?? dest }
        }
      } else if (input.intent === "module-path" && (input.to || input.toFile)) {
        const lead = /^\s*(?:from\s+)(`?[^`\s]+`?)\s*$/i.exec(input.query)
        if (lead) input = { ...input, query: stripEndpointToken(lead[1]) }
      }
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
