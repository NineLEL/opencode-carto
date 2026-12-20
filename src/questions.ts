import type { Query } from "./map"

export function guidance(mode: unknown) {
  const task =
    "Find implementations, callers, dependencies and change impact. Ask 'Who calls save?' or give a symbol and intent. Follow NEXT with the same query. Check H results against source."
  if (mode === "passive") return task
  if (mode === "preferred") return `Start repository navigation here when project instructions allow. ${task}`
  return `Use for code navigation and tracing across files. ${task}`
}

// Only rewrite complete, unambiguous questions. Keep arbitrary keywords literal.
const patterns: [RegExp, NonNullable<Query["intent"]>][] = [
  [/^(?:who|what) calls (.+)$/i, "callers"],
  [/^what does (.+) call$/i, "callees"],
  [/^where is (.+) (?:defined|declared)$/i, "definitions"],
  [/^where is (.+) used$/i, "usages"],
  [/^what (?:changes|breaks) if I (?:rename|change) (.+)$/i, "impact"],
  [/^how does (.+) work$/i, "concept"],
]

export function interpret(input: Query): Query {
  if (input.intent !== undefined || input.strict || input.match === "exact") return input
  const question = input.query.trim().replace(/\?$/, "").replace(/\s+/g, " ")
  for (const [pattern, intent] of patterns) {
    const capture = pattern.exec(question)?.[1]
    if (!capture) continue
    const query = capture.replace(/^`([^`]+)`$/, "$1").replace(/\(\)$/, "")
    if (intent === "concept" && /^[\p{L}\p{N}_$ .-]+$/u.test(query)) return { ...input, query, intent }
    if (/^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$/u.test(query))
      return { ...input, query, intent, match: input.match ?? "exact" }
  }
  return input
}
