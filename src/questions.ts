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
