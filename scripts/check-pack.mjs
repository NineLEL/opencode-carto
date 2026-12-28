import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const reports = Object.values(JSON.parse(readFileSync(0, "utf8")))
assert.equal(reports.length, 1)
const [pkg] = reports
const allowed = new Set(
  [
    "win32-x64-msvc",
    "win32-arm64-msvc",
    "linux-x64-gnu",
    "linux-arm64-gnu",
    "linux-x64-musl",
    "linux-arm64-musl",
    "darwin-arm64",
    "darwin-x64",
  ].map((t) => "native/carto." + t + ".node"),
)
const native = pkg.files.filter((f) => f.path.startsWith("native/") || f.path.endsWith(".node"))
assert.ok(native.length)
for (const f of native) {
  assert.ok(allowed.delete(f.path), f.path)
  assert.ok(f.size > 0 && f.size <= 12 * 1024 * 1024, f.path)
}
if (process.argv.includes("--all")) assert.deepEqual([...allowed], [])
assert.ok(
  pkg.unpackedSize - native.reduce((n, f) => n + f.size, 0) < 1024 * 1024,
  "Non-native package payload exceeds 1 MiB",
)
console.log({ native: native.length, packed: pkg.size, unpacked: pkg.unpackedSize })
