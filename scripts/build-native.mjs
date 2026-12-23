import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const result = spawnSync("cargo", ["build", "--release", "-p", "carto-napi"], {
  cwd: root,
  stdio: "inherit",
})
if (result.status !== 0) process.exit(result.status ?? 1)

const libName =
  process.platform === "win32"
    ? "carto_napi.dll"
    : process.platform === "darwin"
      ? "libcarto_napi.dylib"
      : "libcarto_napi.so"

const src = join(root, "target", "release", libName)
if (!existsSync(src)) {
  console.error(`Expected compiled native addon at ${src}`)
  process.exit(1)
}
const outDir = join(root, "native")
mkdirSync(outDir, { recursive: true })
copyFileSync(src, join(outDir, "carto.node"))
