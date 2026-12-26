import type { Query } from "./map"
import { cachedRefsFor, getSnapshotId, rememberSnapshotId, type GraphFile } from "./graph"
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

const normalizableIntents = new Set([
  "path",
  "module-path",
  "cycles",
  "callers",
  "callees",
  "call-tree",
  "trace",
  "references",
  "usages",
  "definitions",
  "implementations",
  "hierarchy",
  "tests",
  "impact",
  "dependents",
  "dependencies",
  "exports",
  "related",
  "unused",
  "unused-exports",
  "changes",
  "changed-impact",
])

function looksLikePath(token: string): boolean {
  return (
    token.includes("/") ||
    /\.[cm]?[jt]sx?$|\.(?:py|go|rs|java|kt|rb|php|cs|swift|dart|luau?|gd|vue|svelte)$/i.test(token)
  )
}

const selfListIntents = new Set([
  "modules",
  "boundaries",
  "diagram",
  "routes",
  "architecture",
  "health",
  "unused",
  "unused-exports",
  "cycles",
])

const fileTargetIntents = new Set([
  "tests",
  "dependents",
  "call-tree",
  "callers",
  "callees",
  "trace",
  "impact",
  "references",
  "usages",
  "modules",
  "diagram",
  "boundaries",
  "health",
  "unused",
  "unused-exports",
  "dependencies",
  "exports",
  "related",
])

const genericSelfListQuery =
  /^(?:(?:show|list|find|get|display|map|inspect|summarize)\s+)?(?:the\s+|all\s+|this\s+)?(?:(?:repo|repository|project|codebase|app|application|dashboard|http|api)\s+)*(?:layout|architecture|structure|overview|subsystems?|routes?|endpoints?|modules?|boundaries|diagram|health|cycles?|unused(?:\s+exports?)?)\s*\??$/i

export function prepareQuery(input: Query, meta?: CursorMeta): Query {
  // Treat `{ intent: "diagram", query: "diagram" }` or `{ intent: "routes", query: "Show routes" }`
  // or `{ intent: "architecture", query: "Show repository layout" }` as a listing instead of a keyword filter.
  if (input.intent && selfListIntents.has(input.intent) && !input.strict && input.match !== "exact") {
    const q = input.query.trim().toLowerCase()
    if (
      !q ||
      q === input.intent ||
      (input.intent === "unused-exports" && q === "unused exports") ||
      genericSelfListQuery.test(q)
    ) {
      input = { ...input, query: "*" }
    }
  }
  // When a file path is passed as `query` for a graph/file-targetable intent, resolve it as the root targetFile
  // (or scope for file-listing intents) instead of tokenizing `src`/`ts` into a repo-wide scan.
  if (
    input.intent &&
    fileTargetIntents.has(input.intent) &&
    !input.strict &&
    input.match !== "exact" &&
    !input.targetFile
  ) {
    const trimmed = input.query.trim()
    if (trimmed && trimmed !== "*" && !/\s/.test(trimmed) && looksLikePath(trimmed)) {
      const cleanPath = stripEndpointToken(trimmed).replace(/\\/g, "/").replace(/^\.\//, "")
      if (
        (input.intent === "dependencies" || input.intent === "exports" || input.intent === "related") &&
        !input.scope
      ) {
        input = { ...input, scope: cleanPath, query: "*" }
      } else {
        input = {
          ...input,
          targetFile: cleanPath,
          query: "*",
          ...(input.intent === "dependents" ? { zoom: input.zoom ?? 2 } : {}),
        }
      }
    }
  }
  // Support explicit `from` parameter for module-path and path.
  if (input.from) {
    const cleanFrom = stripEndpointToken(input.from)
    if (input.intent === "module-path" || (!input.intent && (input.toFile || looksLikePath(cleanFrom)))) {
      input = {
        ...input,
        intent: input.intent ?? "module-path",
        targetFile: input.targetFile ?? cleanFrom,
        query:
          !input.query.trim() || input.query.trim() === "*" || input.query.trim() === input.from
            ? cleanFrom
            : input.query,
      }
    } else if (input.intent === "path" || (!input.intent && input.to)) {
      input = {
        ...input,
        intent: input.intent ?? "path",
        query: !input.query.trim() || input.query.trim() === "*" ? cleanFrom : input.query,
      }
    }
  }
  // Auto-route bare arrow pairs (`A → B` / `A -> B`) even when intent is omitted.
  if (!input.intent && !input.strict && input.match !== "exact") {
    const arrow = /^\s*(?:from\s+)?(\S+)\s*(?:→|->)\s*(\S+)\s*$/i.exec(input.query)
    if (arrow) {
      const from = stripEndpointToken(arrow[1])
      const dest = stripEndpointToken(arrow[2])
      if (looksLikePath(from) || looksLikePath(dest) || input.toFile) {
        input = {
          ...input,
          intent: "module-path",
          query: from,
          ...(input.to || input.toFile ? {} : { toFile: dest }),
        }
      } else if (!input.to || input.to === dest) {
        input = { ...input, intent: "path", query: from, to: input.to ?? dest, match: "exact" }
      }
    }
  }
  // Restore the same normalized intent on explicit as well as query-only resumes.
  if (input.intent && normalizableIntents.has(input.intent) && !input.strict && input.match !== "exact") {
    const parsed = interpret({ query: input.query })
    const compatibleIntent =
      parsed.intent === input.intent ||
      (input.intent === "usages" && parsed.intent === "references") ||
      (input.intent === "references" && parsed.intent === "usages")
    if (
      parsed.intent &&
      compatibleIntent &&
      (!input.to || !parsed.to || input.to === parsed.to) &&
      (!input.targetFile || !parsed.targetFile || sameModuleHint(input.targetFile, parsed.targetFile)) &&
      (!input.toFile || !parsed.toFile || sameModuleHint(input.toFile, parsed.toFile))
    ) {
      input = {
        ...parsed,
        ...input,
        query: parsed.query,
        match: input.match ?? parsed.match,
      }
    } else if (
      input.intent === "trace" &&
      parsed.intent === "path" &&
      parsed.to &&
      (!input.to || input.to === parsed.to)
    ) {
      // "How does A reach B?" with intent:"trace" asks for a route from A to B.
      input = {
        ...parsed,
        ...input,
        intent: "path",
        query: parsed.query,
        to: input.to ?? parsed.to,
        match: input.match ?? "exact",
      }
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
  const snap = getSnapshotId(files)
  if (snap) {
    if (snap.id !== undefined && typeof native.ambiguityCachedById === "function") {
      const byId = native.ambiguityCachedById(snap.id, input)
      if (byId.hit) return byId.message ?? undefined
    }
    const refs = cachedRefsFor(files)
    if (refs) {
      const fast = native.ambiguityCached(refs, input)
      if (fast.hit) {
        if (fast.snapshotId !== undefined) rememberSnapshotId(snap.sig, fast.snapshotId)
        return fast.message ?? undefined
      }
    }
  }
  return native.ambiguity(files, input) ?? undefined
}

export function nextStep(stop: string, intent?: string): string | undefined {
  return native.nextStep(stop, intent ?? null) ?? undefined
}
