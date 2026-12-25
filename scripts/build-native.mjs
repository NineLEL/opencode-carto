import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, "native")

function isMuslLinux() {
  if (process.platform !== "linux") return false
  if (existsSync("/etc/alpine-release")) return true
  try {
    const report = process.report?.getReport?.()
    if (report?.header && !report.header.glibcVersionRuntime) return true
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
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--target") target = args[++i]
  else if (args[i] === "--name") outName = args[++i]
}

const cargoArgs = ["build", "--release", "-p", "carto-napi"]
if (target) cargoArgs.push("--target", target)

const result = spawnSync("cargo", cargoArgs, { cwd: root, stdio: "inherit" })
if (result.status !== 0) process.exit(result.status ?? 1)

const isWin = target ? target.includes("windows") : process.platform === "win32"
const isMac = target ? target.includes("apple-darwin") : process.platform === "darwin"
const libName = isWin ? "carto_napi.dll" : isMac ? "libcarto_napi.dylib" : "libcarto_napi.so"

const src = target ? join(root, "target", target, "release", libName) : join(root, "target", "release", libName)
if (!existsSync(src)) {
  console.error(`Expected compiled native addon at ${src}`)
  process.exit(1)
}
mkdirSync(outDir, { recursive: true })
const filename = outName || defaultName()
copyFileSync(src, join(outDir, filename))
