import { mkdirSync, copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import assert from "node:assert/strict"
const out = resolve(process.argv[2])
mkdirSync(out)
const pkg = JSON.parse(readFileSync("package.json", "utf8"))
const host = join(out, "plugin")
mkdirSync(host)
const save = (dir, obj) => writeFileSync(join(dir, "package.json"), JSON.stringify(obj, null, 2))
pkg.files = pkg.files.filter((f) => !f.startsWith("native/"))
pkg.optionalDependencies = {}
for (const file of [...pkg.files, "README.md", "LICENSE"]) cpSync(file, join(host, file), { recursive: true })
const targets = [
  "win32-x64-msvc",
  "win32-arm64-msvc",
  "linux-x64-gnu",
  "linux-x64-musl",
  "linux-arm64-gnu",
  "linux-arm64-musl",
  "darwin-x64",
  "darwin-arm64",
]
for (const target of targets) {
  const [os, cpu, abi] = target.split("-")
  const name = "@ninelel/opencode-carto-" + target
  pkg.optionalDependencies[name] = pkg.version
  if (process.argv[3] && process.argv[3] !== target) continue
  const dir = join(out, target)
  mkdirSync(dir)
  const main = "carto." + target + ".node"
  copyFileSync(join("native", main), join(dir, main))
  copyFileSync("LICENSE", join(dir, "LICENSE"))
  save(dir, {
    name,
    version: pkg.version,
    repository: pkg.repository,
    license: pkg.license,
    main,
    files: [main],
    os: [os],
    cpu: [cpu],
    ...(os === "linux" ? { libc: [abi === "gnu" ? "glibc" : "musl"] } : {}),
    publishConfig: pkg.publishConfig,
  })
}
if (process.argv[3]) assert.ok(targets.includes(process.argv[3]))
save(host, pkg)
