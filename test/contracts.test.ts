import { expect, test } from "bun:test"
import { validIntents } from "../src/map"
import { resolvePreset } from "../src/budget"

test("the README intent table matches the runtime intent list", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text()
  const table = readme.split("### Intents")[1].split(/\r?\n\r?\n/)[1]
  const documented = table
    .split("\n")
    .flatMap((line) => [...(line.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]))
  expect([...new Set(documented)].sort()).toEqual([...validIntents].sort())
})

test("the current package version has release notes", async () => {
  const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json()
  const log = await Bun.file(new URL("../CHANGELOG.md", import.meta.url)).text()
  expect(log.split("## [")[1]).toStartWith(`${pkg.version}]`)
})

test("all fixed presets fit the published byte and traversal limits", () => {
  for (const preset of ["tiny", "quick", "normal", "deep", "full"] as const) {
    const { bytes, steps } = resolvePreset(preset)
    expect(bytes).toBeGreaterThanOrEqual(128)
    expect(bytes).toBeLessThanOrEqual(2048)
    expect(steps).toBeGreaterThanOrEqual(1)
    expect(steps).toBeLessThanOrEqual(64)
  }
})
