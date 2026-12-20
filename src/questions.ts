import type { Query } from "./map"

export function guidance(mode: unknown) {
  const task =
    "Find implementations, callers, dependencies and change impact. Ask 'Who calls save?', 'How does run reach save?' or 'Show the call tree for run'. Use targetFile to select a definition. Follow NEXT with the same query. Verify H results in source."
  if (mode === "passive") return task
  if (mode === "preferred") return `Start repository navigation here when project instructions allow. ${task}`
  return `Use for code navigation and tracing across files. ${task}`
}

// Only rewrite complete, unambiguous questions. Keep arbitrary keywords literal.
const patterns: [RegExp, NonNullable<Query["intent"]>][] = [
  [/^(?:find|show) references to (.+)$/i, "references"],
  [/^show (?:the )?hierarchy of (.+)$/i, "hierarchy"],
  [/^show (?:the )?call tree for (.+)$/i, "call-tree"],
  [/^trace callers of (.+)$/i, "trace"],
  [/^which tests call (.+)$/i, "tests"],
  [/^what implements (.+)$/i, "implementations"],
  [/^(?:who|what) calls (.+)$/i, "callers"],
  [/^what does (.+) call$/i, "callees"],
  [/^where is (.+) (?:defined|declared)$/i, "definitions"],
  [/^where is (.+) used$/i, "usages"],
  [/^what (?:changes|breaks) if I (?:rename|change) (.+)$/i, "impact"],
  [/^how does (.+) work$/i, "concept"],
]

function symbolName(text: string) {
  const name = text.replace(/^`([^`]+)`$/, "$1").replace(/\(\)$/, "")
  return /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$/u.test(name) ? name : undefined
}

export function interpret(input: Query): Query {
  if (input.intent !== undefined || input.strict || input.match === "exact") return input
  const question = input.query.trim().replace(/\?$/, "").replace(/\s+/g, " ")
  if (/^what is affected by my changes$/i.test(question)) {
    return { ...input, query: "*", intent: "changed-impact" }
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
  const path =
    /^how does (\S+) reach (\S+)$/i.exec(question) ?? /^(?:show )?(?:the )?path from (\S+) to (\S+)$/i.exec(question)
  if (path) {
    const query = symbolName(path[1])
    const to = symbolName(path[2])
    if (!query || !to || (input.to !== undefined && input.to !== to)) return input
    return { ...input, query, to, intent: "path", match: input.match ?? "exact" }
  }
  for (const [pattern, intent] of patterns) {
    const capture = pattern.exec(question)?.[1]
    if (!capture) continue
    if (intent === "concept") {
      const query = capture.replace(/^`([^`]+)`$/, "$1").replace(/\(\)$/, "")
      if (/^[\p{L}\p{N}_$ .-]+$/u.test(query)) return { ...input, query, intent }
      return input
    }
    const query = symbolName(capture)
    if (query) return { ...input, query, intent, match: input.match ?? "exact" }
  }
  return input
}

function moduleName(text: string) {
  const path = text.replace(/^`([^`]+)`$/, "$1").replace(/\\/g, "/")
  if (!path.split("/").every((part) => /^[\p{L}\p{N}_@-][\p{L}\p{N}\p{M}_@.-]*$/u.test(part))) return
  return /\.[a-z0-9]+$/i.test(path) ? path : undefined
}
