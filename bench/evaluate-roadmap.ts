import { execFileSync } from "node:child_process"
import { rm } from "node:fs/promises"
import { fixture, sample } from "./roadmap"
import baseline from "../docs/roadmap-550.json"

export function compareRoadmap(
  candidate: typeof baseline,
  bytes: number,
  calls: number,
  evidence: boolean,
  mutations: boolean,
) {
  const deltas = {
    coldP95Percent: (candidate.coldP95Ms / baseline.coldP95Ms - 1) * 100,
    warmP95Percent: (candidate.warmP95Ms / baseline.warmP95Ms - 1) * 100,
    contextReductionPercent: (1 - bytes / baseline.investigation.bytes) * 100,
    callReductionPercent: (1 - calls / baseline.investigation.calls) * 100,
  }
  const checks = {
    identicalBudget: JSON.stringify(candidate.budget) === JSON.stringify(baseline.budget),
    stable: candidate.stable,
    resolvedPrecision: candidate.resolvedPrecision >= 0.99,
    callerRecall: candidate.callerRecall >= 0.95,
    zeroStale: mutations,
    warmP95: candidate.warmP95Ms <= baseline.warmP95Ms * 1.1,
    investigationEvidence: evidence,
    context: evidence && bytes <= baseline.investigation.bytes * 0.75,
    calls: evidence && calls <= baseline.investigation.calls * 0.7,
  }
  return {
    deltas,
    checks,
    failures: Object.entries(checks)
      .filter(([, ok]) => !ok)
      .map(([name]) => name),
  }
}

if (import.meta.main) {
  const candidate = JSON.parse(execFileSync(process.execPath, ["bench/roadmap.ts"], { encoding: "utf8" }))
  const root = await fixture()
  try {
    const investigate = (toFile: string) =>
      sample(root, {
        id: "context",
        query: { query: "submit", intent: "context", to: "persist", toFile },
        expected: [],
        forbidden: [],
      })
    const context = await investigate("store.ts")
    const disconnected = await investigate("fake.ts")
    const evidence =
      context.hits.length === 4 &&
      context.hits.every(
        (hit, i) =>
          hit.line === 2 &&
          hit.file === ["app.ts", "app.ts", "api.ts", "app.test.ts"][i] &&
          hit.conf === (i === 0 ? "D" : "R") &&
          hit.target === [undefined, "api.ts:checkout", "store.ts:persist", "app.ts:submit"][i],
      ) &&
      context.hits[0].symbol === "submit" &&
      disconnected.hits.length === 2 &&
      disconnected.hits.every((hit) => !hit.target || hit.target === "app.ts:submit")
    const mutations = Bun.spawnSync([process.execPath, "test", "test/cache-mutations.test.ts"])
    const log = mutations.stderr.toString() + mutations.stdout.toString()
    const comparison = compareRoadmap(
      candidate,
      context.bytes,
      context.calls,
      evidence,
      mutations.exitCode === 0 && /\b6 pass\b/.test(log),
    )
    console.log(
      JSON.stringify(
        {
          scripted: true,
          baseline: baseline.revision,
          candidate,
          context,
          disconnected,
          mutationExit: mutations.exitCode,
          mutationSummary: log.split(/\r?\n/).filter((line) => /\d+ (?:pass|fail|skip)|error:/.test(line)),
          ...comparison,
        },
        null,
        2,
      ),
    )
    if (comparison.failures.length) process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
