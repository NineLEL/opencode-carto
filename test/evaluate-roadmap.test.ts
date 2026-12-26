import { test, expect } from "bun:test"
import baseline from "../docs/roadmap-550.json"
import { compareRoadmap } from "../bench/evaluate-roadmap"

test("evaluate the fixed 5.5.0 gates and reject missing evidence regardless of response size", () => {
  expect(compareRoadmap({ ...baseline, warmP95Ms: baseline.warmP95Ms * 1.1 }, 642, 2, true, true).failures).toEqual([])
  expect(
    compareRoadmap(
      { ...baseline, callerRecall: 0.94, resolvedPrecision: 0.98, warmP95Ms: baseline.warmP95Ms * 1.11 },
      643,
      3,
      true,
      false,
    ).failures,
  ).toEqual(["resolvedPrecision", "callerRecall", "zeroStale", "warmP95", "context", "calls"])
  expect(compareRoadmap(baseline, 1, 1, false, true).failures).toEqual(["investigationEvidence", "context", "calls"])
})
