import { expect, test } from "bun:test"
import { isMuslLinux, platformBinaries, PREBUILT_NATIVE_BINARIES } from "../src/native"

test("platformBinaries maps all 8 prebuilt targets accurately", () => {
  expect(platformBinaries("win32", "x64")).toEqual(["carto.win32-x64-msvc.node"])
  expect(platformBinaries("win32", "arm64")).toEqual(["carto.win32-arm64-msvc.node"])
  expect(platformBinaries("linux", "x64", false)).toEqual(["carto.linux-x64-gnu.node"])
  expect(platformBinaries("linux", "arm64", false)).toEqual(["carto.linux-arm64-gnu.node"])
  expect(platformBinaries("linux", "x64", true)).toEqual(["carto.linux-x64-musl.node", "carto.linux-x64-gnu.node"])
  expect(platformBinaries("linux", "arm64", true)).toEqual([
    "carto.linux-arm64-musl.node",
    "carto.linux-arm64-gnu.node",
  ])
  expect(platformBinaries("darwin", "arm64")).toEqual(["carto.darwin-arm64.node"])
  expect(platformBinaries("darwin", "x64")).toEqual(["carto.darwin-x64.node"])
  expect(platformBinaries("freebsd", "x64")).toEqual(["carto.node"])

  const primaries = [
    platformBinaries("win32", "x64")[0],
    platformBinaries("win32", "arm64")[0],
    platformBinaries("linux", "x64", false)[0],
    platformBinaries("linux", "arm64", false)[0],
    platformBinaries("linux", "x64", true)[0],
    platformBinaries("linux", "arm64", true)[0],
    platformBinaries("darwin", "arm64")[0],
    platformBinaries("darwin", "x64")[0],
  ]
  expect(primaries).toEqual([...PREBUILT_NATIVE_BINARIES])
})

test("isMuslLinux detects glibc vs musl across runtime report and filesystem fallbacks", () => {
  expect(isMuslLinux({ platform: "darwin", arch: "arm64", fileExists: () => true })).toBe(false)
  expect(isMuslLinux({ platform: "win32", arch: "x64", fileExists: () => true })).toBe(false)

  // Runtime glibcVersionRuntime wins even if musl files happen to exist on disk.
  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: () => ({ header: { glibcVersionRuntime: "2.39" } }),
      fileExists: () => true,
    }),
  ).toBe(false)

  // Missing glibcVersionRuntime in process.report indicates musl.
  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: () => ({ header: {} }),
      fileExists: () => false,
    }),
  ).toBe(true)

  // sharedObjects fallback.
  expect(
    isMuslLinux({
      platform: "linux",
      arch: "arm64",
      getReport: () => ({ sharedObjects: ["/lib/ld-musl-aarch64.so.1"] }),
      fileExists: () => false,
    }),
  ).toBe(true)

  // Filesystem fallbacks when process.report is unavailable.
  const noReport = () => undefined
  const emptyList = () => [] as string[]
  const noRead = () => {
    throw new Error("ENOENT")
  }

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: noReport,
      fileExists: (p) => p === "/etc/alpine-release",
      listDir: emptyList,
      readFile: noRead,
    }),
  ).toBe(true)

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: noReport,
      fileExists: (p) => p === "/lib/ld-musl-x86_64.so.1",
      listDir: emptyList,
      readFile: noRead,
    }),
  ).toBe(true)

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "arm64",
      getReport: noReport,
      fileExists: (p) => p === "/lib/ld-musl-aarch64.so.1",
      listDir: emptyList,
      readFile: noRead,
    }),
  ).toBe(true)

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: noReport,
      fileExists: () => false,
      listDir: () => ["ld-musl-x86_64.so.1"],
      readFile: noRead,
    }),
  ).toBe(true)

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: noReport,
      fileExists: () => false,
      listDir: emptyList,
      readFile: () => "musl libc (x86_64)",
    }),
  ).toBe(true)

  expect(
    isMuslLinux({
      platform: "linux",
      arch: "x64",
      getReport: noReport,
      fileExists: () => false,
      listDir: () => ["x86_64-linux-gnu"],
      readFile: () => "ldd (Ubuntu GLIBC 2.39) 2.39",
    }),
  ).toBe(false)
})

test("README and GitHub Actions workflows cover all 8 prebuilt native binaries safely", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text()
  const pipelineYml = await Bun.file(new URL("../.github/workflows/native-pipeline.yml", import.meta.url)).text()
  const ciYml = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text()
  const publishYml = await Bun.file(new URL("../.github/workflows/publish.yml", import.meta.url)).text()
  const macosSmokeYml = await Bun.file(new URL("../.github/workflows/macos-smoke.yml", import.meta.url)).text()
  const winArmSmokeYml = await Bun.file(new URL("../.github/workflows/windows-arm64-smoke.yml", import.meta.url)).text()

  for (const binary of PREBUILT_NATIVE_BINARIES) {
    expect(readme).toContain(binary)
    expect(pipelineYml).toContain(binary)
  }
  expect(ciYml).toContain("./.github/workflows/native-pipeline.yml")
  expect(publishYml).toContain("./.github/workflows/native-pipeline.yml")
  expect(pipelineYml).not.toContain("macos-latest")
  expect(publishYml).not.toContain("macos-latest")
  expect(macosSmokeYml).toContain("carto-native-darwin-arm64")
  expect(macosSmokeYml).toContain("carto-native-darwin-x64")
  expect(macosSmokeYml).toContain("macos-queue-watch")
  expect(winArmSmokeYml).toContain("windows-11-arm")
  expect(winArmSmokeYml).toContain("windows-arm64-queue-watch")
})
