import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, "native")

const TARGET_TO_BINARY = {
  "x86_64-pc-windows-msvc": "carto.win32-x64-msvc.node",
  "aarch64-pc-windows-msvc": "carto.win32-arm64-msvc.node",
  "x86_64-unknown-linux-gnu": "carto.linux-x64-gnu.node",
  "aarch64-unknown-linux-gnu": "carto.linux-arm64-gnu.node",
  "x86_64-unknown-linux-musl": "carto.linux-x64-musl.node",
  "aarch64-unknown-linux-musl": "carto.linux-arm64-musl.node",
  "aarch64-apple-darwin": "carto.darwin-arm64.node",
  "x86_64-apple-darwin": "carto.darwin-x64.node",
}

function isMuslLinux() {
  if (process.platform !== "linux") return false
  try {
    const report = process.report?.getReport?.()
    if (report?.header?.glibcVersionRuntime) return false
    if (
      Array.isArray(report?.sharedObjects) &&
      report.sharedObjects.some((entry) => entry.includes("libc.musl-") || entry.includes("ld-musl-"))
    ) {
      return true
    }
    if (report?.header && !report.header.glibcVersionRuntime) return true
  } catch {
    // ignore and fall back to filesystem checks
  }
  if (existsSync("/etc/alpine-release")) return true
  const ldMuslArch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch
  if (existsSync(`/lib/ld-musl-${ldMuslArch}.so.1`)) return true
  try {
    if (readdirSync("/lib").some((entry) => entry.startsWith("ld-musl-"))) return true
  } catch {
    // ignore
  }
  try {
    if (readFileSync("/usr/bin/ldd", "utf8").includes("musl")) return true
  } catch {
    // ignore
  }
  return false
}

function defaultName(platform = process.platform, arch = process.arch) {
  if (platform === "win32" && arch === "x64") return "carto.win32-x64-msvc.node"
  if (platform === "win32" && arch === "arm64") return "carto.win32-arm64-msvc.node"
  if (platform === "linux" && arch === "x64") {
    return isMuslLinux() ? "carto.linux-x64-musl.node" : "carto.linux-x64-gnu.node"
  }
  if (platform === "linux" && arch === "arm64") {
    return isMuslLinux() ? "carto.linux-arm64-musl.node" : "carto.linux-arm64-gnu.node"
  }
  if (platform === "darwin" && arch === "arm64") return "carto.darwin-arm64.node"
  if (platform === "darwin" && arch === "x64") return "carto.darwin-x64.node"
  return "carto.node"
}

if (process.env.CARTO_SKIP_NATIVE_BUILD === "1") {
  const present = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith(".node")) : []
  if (!present.length) {
    console.error(`CARTO_SKIP_NATIVE_BUILD=1 was set, but no .node binaries exist in ${outDir}`)
    process.exit(1)
  }
  console.log(`Using prebuilt native binaries: ${present.join(", ")}`)
  process.exit(0)
}

const args = process.argv.slice(2)
let target
let outName
let useZigbuild = process.env.CARTO_USE_ZIGBUILD === "1"
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--target") target = args[++i]
  else if (args[i] === "--name") outName = args[++i]
  else if (args[i] === "--zigbuild") useZigbuild = true
}

const baseTarget = target ? target.replace(/\.\d+(?:\.\d+)*$/, "") : undefined
const cargoSubcommand = useZigbuild ? "zigbuild" : "build"
const cargoArgs = [cargoSubcommand, "--release", "-p", "carto-napi"]
if (target) cargoArgs.push("--target", target)

const env = { ...process.env }
const isMuslTarget = baseTarget ? baseTarget.includes("linux-musl") : isMuslLinux()
if (isMuslTarget && !(env.RUSTFLAGS ?? "").includes("crt-static")) {
  env.RUSTFLAGS = `${env.RUSTFLAGS ? `${env.RUSTFLAGS} ` : ""}-C target-feature=-crt-static`
}
if (baseTarget === "aarch64-apple-darwin" && !env.MACOSX_DEPLOYMENT_TARGET) {
  env.MACOSX_DEPLOYMENT_TARGET = "11.0"
} else if (baseTarget === "x86_64-apple-darwin" && !env.MACOSX_DEPLOYMENT_TARGET) {
  env.MACOSX_DEPLOYMENT_TARGET = "10.13"
}

const result = spawnSync("cargo", cargoArgs, { cwd: root, env, stdio: "inherit" })
if (result.status !== 0) process.exit(result.status ?? 1)

const isWin = baseTarget ? baseTarget.includes("windows") : process.platform === "win32"
const isMac = baseTarget ? baseTarget.includes("apple-darwin") : process.platform === "darwin"
const libName = isWin ? "carto_napi.dll" : isMac ? "libcarto_napi.dylib" : "libcarto_napi.so"

const src = baseTarget ? join(root, "target", baseTarget, "release", libName) : join(root, "target", "release", libName)
if (!existsSync(src)) {
  console.error(`Expected compiled native addon at ${src}`)
  process.exit(1)
}
mkdirSync(outDir, { recursive: true })
const filename = outName || (baseTarget && TARGET_TO_BINARY[baseTarget]) || defaultName()
const dest = join(outDir, filename)
try {
  copyFileSync(src, dest)
} catch (err) {
  if (err && typeof err === "object" && "code" in err && err.code === "EBUSY" && existsSync(dest)) {
    const backup = join(tmpdir(), `${filename}.${process.pid}.${Date.now()}.old`)
    renameSync(dest, backup)
    copyFileSync(src, dest)
    try {
      rmSync(backup, { force: true })
    } catch {
      // Locked by an active host process; OS temp cleanup will collect it once exited.
    }
  } else {
    throw err
  }
}
