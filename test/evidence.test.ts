import { expect, test } from "bun:test"
import { gates, verifyReport } from "../bench/evidence"

test("publishing requires all eight reviews and paired adoption evidence for this commit", () => {
  const commit = "a".repeat(40)
  const row = {
    task: "find",
    category: "first" as const,
    trace: "https://example.org/run",
    tokens: 10,
    calls: 1,
    used: true,
    first: true,
    useful: true,
    correct: true,
  }
  const control = { ...row, task: "other", category: "control" as const, used: false, first: false, useful: false }
  const candidate = [row, control]
  const runs = {
    baseline: [{ ...row, calls: 2, tokens: 20 }, control],
    balanced: candidate,
    preferred: candidate,
    passive: candidate,
  }
  const report = {
    version: "4.0.0",
    commit,
    gates: Object.fromEntries(gates.map((g) => [g, { status: "pass", reviewer: "reviewer", evidence: row.trace }])),
    models: { one: runs, two: runs },
  }
  const check = () => verifyReport(report, report.version, commit)
  expect(check).not.toThrow()
  expect(() => verifyReport({ ...report, models: { one: runs, "one ": runs } }, report.version, commit)).toThrow(
    "model version",
  )
  const trace = row.trace
  row.trace = "https://bad:port/trace"
  expect(check).toThrow("Invalid task or trace")
  row.trace = trace
  row.calls = Number.MAX_SAFE_INTEGER
  expect(check).toThrow("Invalid total counts")
  row.calls = 1
  expect(() => verifyReport(report, report.version, "b".repeat(40))).toThrow()
  for (const g of gates) {
    report.gates[g].status = "pending"
    expect(check).toThrow()
    report.gates[g].status = "pass"
  }
  row.tokens = 18
  expect(check).toThrow("Adoption thresholds")
  row.tokens = 10
  runs.baseline[0].task = "different"
  expect(check).toThrow("Unpaired")
})
