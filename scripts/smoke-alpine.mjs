import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`

if (process.platform !== "linux") {
  throw new Error(`Expected Linux musl environment, got ${process.platform}/${process.arch}`)
}

const report = process.report?.getReport?.()
const glibc = report?.header?.glibcVersionRuntime
if (glibc) {
  throw new Error(`Expected musl Linux environment, but detected glibc ${glibc} on ${runtime}`)
}

const muslBinary = join(root, "native", `carto.linux-${process.arch}-musl.node`)
if (!existsSync(muslBinary)) {
  throw new Error(`Missing musl native addon at ${muslBinary}`)
}

const require = createRequire(import.meta.url)
const addon = require(muslBinary)
const tokens = addon.tokenize("loadCartoConfig")
if (!Array.isArray(tokens) || !tokens.includes("carto")) {
  throw new Error(`Unexpected tokenize output from ${muslBinary}: ${JSON.stringify(tokens)}`)
}

const distEntry = join(root, "dist", "index.js")
if (!existsSync(distEntry)) {
  throw new Error(`Missing built entry at ${distEntry}`)
}

const { default: plugin } = await import(pathToFileURL(distEntry).href)
const cwd = mkdtempSync(join(tmpdir(), "carto-alpine-smoke-"))
try {
  let tool
  const registration = { dispose: async () => {} }
  const transform = async (cb) => {
    cb({ get: () => undefined, add: (x) => (tool = x), update: () => {} })
    return registration
  }
  const cleanup = await plugin.setup({
    tool: { transform },
    agent: { transform },
    location: { directory: cwd },
    session: { hook: async () => registration },
    permission: { assert: async () => {} },
  })
  writeFileSync(join(cwd, "api.ts"), "export function send() {}\n")
  writeFileSync(join(cwd, "client.ts"), "import { send } from './api'\nsend()\n")
  for (const request of [
    { query: "send", intent: "callers" },
    { query: "send", intent: "usages" },
    { query: "Who calls send?" },
  ]) {
    const { content } = await tool.execute(
      { ...request, format: "json", preset: "full" },
      { sessionID: "alpine-smoke", signal: AbortSignal.timeout(10000) },
    )
    const parsed = JSON.parse(content)
    if (!parsed.hits?.some((h) => h.file === "client.ts" && h.line === 2 && h.conf === "R")) {
      throw new Error(`Alpine smoke query failed (${runtime}): ${content}`)
    }
  }
  await cleanup()
  console.log(`OK Alpine musl smoke test passed on ${runtime} (${process.arch})`)
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
