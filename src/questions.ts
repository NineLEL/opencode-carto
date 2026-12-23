import type { Intent, Query } from "./map"
import type { GraphFile } from "./graph"
import type { CursorMeta } from "./budget"

export function guidance(mode: unknown) {
  const task =
    "Find implementations, trace callers, explore unfamiliar code and assess change impact. Ask 'Who calls save?', 'Where is save defined?', 'How does run reach save?' or 'Who imports src/api.ts?' with query alone. Set scope to a known source folder if it includes all relevant files. Use targetFile to select a definition. For behavior, concurrency or cache questions, start with a narrow Carto trace, callers, usages or definitions query using exact symbols; do not start with a broad concept search or immediately read large source files. Keep bytes near 1024, follow NEXT with the same query and cursor only when needed, and report the relevant coordinates. Verify H results in source. The carto subagent can trace across files and return coordinates, relationships, confidence and gaps."
  if (mode === "passive") return task
  if (mode === "preferred") return `Start repository navigation here when user and project instructions allow. ${task}`
  return `Use for symbol lookups, imports and call paths when user and project instructions allow. One query can replace several text searches and file reads with file:line evidence. ${task}`
}

// Only rewrite complete, unambiguous questions. Keep arbitrary keywords literal.
const reports: [RegExp, Intent][] = [
  [/^(?:what is affected by my changes|what do my changes affect)$/i, "changed-impact"],
  [/^(?:which files changed|show (?:my |git )?changes)$/i, "changes"],
  [/^(?:show|find|list) (?:the )?(?:project |repository )?(?:entry points|architecture)$/i, "architecture"],
  [/^(?:show|list) (?:the )?(?:project |repository )?layout$/i, "understand"],
  [/^(?:show|find|list) (?:all )?(?:api )?routes$/i, "routes"],
  [/^(?:show|find|list) (?:all )?config(?:uration)? files$/i, "config"],
  [/^(?:show|find|list) (?:all )?(?:public )?exports$/i, "exports"],
  [/^(?:show|find|list) (?:all )?(?:import|dependency|module) cycles$/i, "cycles"],
  [/^(?:show|find|list) (?:all )?unused functions$/i, "unused"],
  [/^(?:show|find|list) (?:all )?unused exports$/i, "unused-exports"],
  [/^(?:show|list) (?:the )?(?:module graph|module imports)$/i, "modules"],
  [/^(?:show|draw) (?:the |a )?(?:module|dependency) diagram$/i, "diagram"],
  [/^(?:show|list) (?:the )?module boundaries$/i, "boundaries"],
  [/^show (?:the )?module health$/i, "health"],
]

const files: [RegExp, Intent][] = [
  [/^what does (\S+) import$/i, "dependencies"],
  [/^(?:who|what) imports (\S+)$/i, "dependents"],
  [/^what does (\S+) export$/i, "exports"],
  [/^(?:show|list) (?:the )?exports (?:of|from) (\S+)$/i, "exports"],
  [/^(?:show|find) files related to (\S+)$/i, "related"],
]

const patterns: [RegExp, Intent][] = [
  [/^(?:find|show) references to (.+)$/i, "references"],
  [/^show (?:the )?hierarchy of (.+)$/i, "hierarchy"],
  [/^show (?:the )?call tree for (.+)$/i, "call-tree"],
  [/^trace callers of (.+)$/i, "trace"],
  [/^(?:which|what) tests (?:call|cover) (.+)$/i, "tests"],
  [/^(?:what implements|find implementations of) (.+)$/i, "implementations"],
  [/^where (?:can|should) I extend (.+)$/i, "extend"],
  [/^where (?:can|should) I debug (.+)$/i, "debug"],
  [/^(?:show|find) tests for (.+)$/i, "test"],
  [/^where is (.+) (?:thrown|raised)$/i, "error"],
  [/^(?:who|what) calls (.+)$/i, "callers"],
  [/^what does (.+) call$/i, "callees"],
  [/^(?:where is (.+) (?:defined|declared)|find (?:the )?definition of (.+))$/i, "definitions"],
  [/^(?:where is (.+) used|find usages of (.+))$/i, "usages"],
  [/^what (?:changes|breaks) if I (?:rename|change) (.+)$/i, "impact"],
  [/^how does (.+) work$/i, "concept"],
]

function symbolName(text: string) {
  const name = text.replace(/^`([^`]+)`$/, "$1").replace(/\(\)$/, "")
  return /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$/u.test(name) ? name : undefined
}

function literal(input: Query) {
  return input.intent !== undefined || input.strict || input.match === "exact"
}

const normalize = (query: string) => query.trim().replace(/\?$/, "").trimEnd().replace(/\s+/g, " ")

// File questions may narrow an explicit folder but never escape it. Compare
// complete path components so `src` cannot select a file in `src-old`.
function inScope(file: string, scope?: string) {
  if (!scope) return true
  const folder = scope.replace(/\\/g, "/").replace(/\/+$/, "")
  return !!folder && (file === folder || file.startsWith(folder + "/"))
}

export function prepareQuery(input: Query, meta?: CursorMeta): Query {
  if (input.scope === ".") input = { ...input, scope: "" }
  if (input.targetFile?.includes("\\")) input = { ...input, targetFile: input.targetFile.replace(/\\/g, "/") }
  if (input.toFile?.includes("\\")) input = { ...input, toFile: input.toFile.replace(/\\/g, "/") }
  if (!meta) return interpret(input)
  if (!meta.originalQuestion) return input
  // The original match mode, filters and endpoints live in the cursor. Only
  // narrow a repeated folder argument as we did on the first page.
  const scope = input.scope === undefined ? undefined : interpret(input).scope
  return { ...input, query: meta.query, scope }
}

export function needsSymbol(input: Query) {
  if (literal(input)) return false
  return /^(?:(?:who|what) calls|what (?:changes|breaks) if I (?:change|rename)) (?:it|this|that|(?:this|that) (?:function|method|symbol))$/i.test(
    normalize(input.query),
  )
}

export function interpret(input: Query): Query {
  if (literal(input) || needsSymbol(input)) return input
  const question = normalize(input.query)
  for (const [pattern, intent] of reports) {
    if (!pattern.test(question)) continue
    if (intent === "understand") return { ...input, query: "*", intent, zoom: input.zoom ?? 0 }
    return { ...input, query: "*", intent }
  }
  const history = /^show (?:the )?history of (\S+) in (\S+)$/i.exec(question)
  if (history) {
    const query = symbolName(history[1])
    const scope = moduleName(history[2])
    if (!query || !scope || !inScope(scope, input.scope)) return input
    if (input.targetFile !== undefined && input.targetFile !== scope) return input
    return { ...input, intent: "history", query, scope }
  }
  for (const [pattern, intent] of files) {
    const capture = pattern.exec(question)?.[1]
    if (!capture) continue
    const file = moduleName(capture)
    if (!file || (input.targetFile !== undefined && input.targetFile !== file)) return input
    if (intent === "dependencies" || intent === "exports") {
      if (!inScope(file, input.scope)) return input
      return { ...input, query: "*", intent, scope: file }
    }
    return { ...input, query: "*", intent, targetFile: file }
  }
  const flow = /^how does (\S+) flow through (\S+)$/i.exec(question)
  if (flow) {
    const expression = symbolName(flow[1])
    const query = symbolName(flow[2])
    if (!expression || expression.includes(".") || flow[1].includes("(") || !query) return input
    if (input.expression !== undefined && input.expression !== expression) return input
    return { ...input, query, expression, intent: "flow", match: input.match ?? "exact" }
  }
  const modules = /^(?:show )?(?:the )?import path from (\S+) to (\S+)$/i.exec(question)
  if (modules) {
    const source = moduleName(modules[1])
    const destination = moduleName(modules[2])
    if (!source || !destination) return input
    if (input.targetFile !== undefined && input.targetFile !== source) return input
    if (input.toFile !== undefined && input.toFile !== destination) return input
    if (input.to !== undefined && input.to !== destination) return input
    return { ...input, query: source, targetFile: source, toFile: destination, intent: "module-path" }
  }
  // A descriptive origin gives us no source identifier. Trace the known
  // destination and let the caller inspect the resolved upstream edges.
  const upstream = /^how does (?:the|a|an) [\p{L}\p{N}_ -]+ reach (\S+)$/iu.exec(question)
  if (upstream && input.to === undefined && input.toFile === undefined && input.targetFile === undefined) {
    const query = symbolName(upstream[1])
    if (query) return { ...input, query, intent: "trace", match: input.match ?? "exact" }
  }
  const path =
    /^how does (\S+) reach (\S+)$/i.exec(question) ?? /^(?:show )?(?:the )?path from (\S+) to (\S+)$/i.exec(question)
  if (path) {
    const query = symbolName(path[1])
    const to = symbolName(path[2])
    if (!query || !to || (input.to !== undefined && input.to !== to)) return input
    return { ...input, query, to, intent: "path", match: input.match ?? "exact" }
  }
  for (const [pattern, intent] of patterns) {
    const result = pattern.exec(question)
    const capture = result?.[1] ?? result?.[2]
    if (!capture) continue
    if (intent === "concept") {
      const query = capture.replace(/^`([^`]+)`$/, "$1").replace(/\(\)$/, "")
      if (/^[\p{L}\p{N}_$ .-]+$/u.test(query)) return { ...input, query, intent }
      return input
    }
    const query = symbolName(capture)
    if (query) {
      if (["error", "test", "extend", "debug"].includes(intent)) return { ...input, query, intent }
      return { ...input, query, intent, match: input.match ?? "exact" }
    }
  }
  return input
}

function moduleName(text: string) {
  const path = text.replace(/^`([^`]+)`$/, "$1").replace(/\\/g, "/")
  if (!path.split("/").every((part) => /^[\p{L}\p{N}\p{So}_@-][\p{L}\p{N}\p{M}\p{So}_@.-]*$/u.test(part))) return
  return /\.[a-z0-9]+$/i.test(path) ? path : undefined
}

// Count distinct definitions, including a candidate with no incoming calls. A
// shortest path alone cannot tell the user that another endpoint was possible.
export function ambiguity(files: GraphFile[], input: Query) {
  if (
    !input.intent ||
    input.match !== "exact" ||
    !["callers", "callees", "call-tree", "path", "trace", "tests", "references", "impact"].includes(input.intent)
  )
    return
  const multiple = (name: string, file?: string, destination = false) => {
    if (file) return false
    let first: string | undefined
    const suffix = `.${name}`
    for (const f of files) {
      if (
        !f.symbols.some(
          (s) =>
            (s.name === name || s.name.endsWith(suffix)) &&
            (destination || !input.exported || s.exported) &&
            (destination || !input.kind?.length || input.kind.some((k) => k.toLowerCase() === (s.kind ?? "function"))),
        )
      )
        continue
      if (first && first !== f.file) return true
      first = f.file
    }
    return false
  }
  const start = multiple(input.query, input.targetFile)
  const end = input.intent === "path" && input.to && multiple(input.to, input.toFile, true)
  if (start || end)
    return `Multiple definitions; set ${start && end ? "targetFile and toFile" : start ? "targetFile" : "toFile"}`
}

export function nextStep(stop: string, intent?: string) {
  if (stop === "stale_cursor" || stop === "invalid_cursor") return "Restart without cursor"
  if (stop === "invalid_stamp") return "Restart without since"
  if (stop === "missing_destination") return intent === "module-path" ? "Specify toFile" : "Specify to"
  if (stop === "file_required") return "Set scope to a file"
  if (stop === "partial") return "Narrow scope or check coverage with stats"
  if (stop !== "no_matches") return
  if (intent === "path" || intent === "module-path") return "Check endpoints, scope and depth"
  if (intent === "callers" || intent === "tests") return "Widen scope or try references"
  if (intent === "changes" || intent === "changed-impact") return "Check Git status and scope"
  return "Check spelling, scope and filters"
}
