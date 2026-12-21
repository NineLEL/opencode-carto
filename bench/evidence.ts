export const gates = [
  "correctness",
  "accuracy",
  "performance",
  "compatibility",
  "reliability",
  "migration",
  "adoption",
  "release",
] as const

type Trial = {
  task: string
  category: "first" | "navigation" | "control"
  trace: string
  tokens: number
  calls: number
  correct: boolean
  used: boolean
  first: boolean
  useful: boolean
}

function requireEvidence(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

function link(value: unknown) {
  if (typeof value !== "string" || !/^https:\/\/[^\s/]+\/\S+$/.test(value) || !URL.canParse(value)) return false
  const url = new URL(value)
  return !!url.hostname && !url.username && !url.password
}

export function score(trials: Trial[]) {
  requireEvidence(Array.isArray(trials) && trials.length, "Missing trials")
  for (const t of trials) {
    requireEvidence(
      typeof t.task === "string" &&
        t.task.trim() &&
        link(t.trace) &&
        ["first", "navigation", "control"].includes(t.category),
      "Invalid task or trace",
    )
    requireEvidence(
      [t.tokens, t.calls].every((n) => Number.isSafeInteger(n) && n >= 0) && t.tokens > 0,
      "Invalid counts",
    )
    requireEvidence(
      [t.correct, t.used, t.first, t.useful].every((v) => typeof v === "boolean") &&
        (t.used ? t.calls > 0 : !t.first && !t.useful),
      "Invalid tool outcomes",
    )
  }
  const nav = trials.filter((t) => t.category !== "control")
  const first = nav.filter((t) => t.category === "first")
  const controls = trials.filter((t) => t.category === "control")
  const used = nav.filter((t) => t.used)
  requireEvidence(
    first.length && controls.length && new Set(trials.map((t) => t.task)).size === trials.length,
    "Missing controls, first choices or duplicate tasks",
  )
  const calls = nav.reduce((n, t) => n + t.calls, 0)
  const tokens = nav.reduce((n, t) => n + t.tokens, 0)
  requireEvidence(Number.isSafeInteger(calls * 10) && Number.isSafeInteger(tokens * 10), "Invalid total counts")
  return {
    navigationTasks: nav.length,
    firstTasks: first.length,
    controlTasks: controls.length,
    usedTasks: used.length,
    totalTasks: trials.length,
    adoption: used.length / nav.length,
    first: first.filter((t) => t.first).length / first.length,
    useful: used.length ? used.filter((t) => t.useful).length / used.length : null,
    unnecessary: controls.filter((t) => t.used).length / controls.length,
    calls,
    tokens,
    correct: trials.filter((t) => t.correct).length,
  }
}

export function verifyAdoption(
  models: Record<string, Record<"baseline" | "balanced" | "passive" | "preferred", Trial[]>>,
) {
  requireEvidence(
    models && !Array.isArray(models) && Object.keys(models).length >= 2,
    "Need paired runs on multiple models",
  )
  const tasks = (rows: Trial[]) => JSON.stringify(rows.map((t) => [t.task, t.category]).sort())
  let expected: string | undefined
  for (const [model, runs] of Object.entries(models)) {
    requireEvidence(model.trim() && model === model.trim(), "Missing model version")
    for (const mode of ["baseline", "balanced", "passive", "preferred"] as const) {
      score(runs[mode])
      expected ??= tasks(runs[mode])
      requireEvidence(tasks(runs[mode]) === expected, "Unpaired tasks")
    }
    const base = score(runs.baseline)
    const candidate = score(runs.balanced)
    requireEvidence(
      candidate.adoption >= 0.9 &&
        candidate.first >= 0.8 &&
        candidate.useful !== null &&
        candidate.useful >= 0.95 &&
        candidate.unnecessary <= 0.05 &&
        base.calls > 0 &&
        candidate.calls * 10 <= base.calls * 7 &&
        candidate.tokens * 10 <= base.tokens * 7 &&
        candidate.correct >= base.correct,
      `Adoption thresholds failed: ${model}`,
    )
  }
}

export function verifyReport(
  report: {
    version: string
    commit: string
    gates: Record<string, { status: string; reviewer: string; evidence: string }>
    models: Parameters<typeof verifyAdoption>[0]
  },
  version: string,
  commit: string,
) {
  requireEvidence(
    report.version === version && report.commit === commit && /^[a-f0-9]{40}$/.test(commit),
    "Wrong release candidate",
  )
  for (const gate of gates) {
    const item = report.gates[gate]
    requireEvidence(
      item?.status === "pass" && typeof item.reviewer === "string" && item.reviewer.trim() && link(item.evidence),
      `Missing approval: ${gate}`,
    )
  }
  verifyAdoption(report.models)
}

if (import.meta.main) {
  const [path, version, commit] = process.argv.slice(2)
  const report = await Bun.file(path).json()
  verifyReport(report, version, commit)
  for (const [name, runs] of Object.entries(report.models as Parameters<typeof verifyAdoption>[0])) {
    for (const mode of ["baseline", "balanced", "passive", "preferred"] as const)
      console.log(JSON.stringify({ model: name, mode, ...score(runs[mode]) }))
  }
}
