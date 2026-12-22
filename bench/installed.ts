import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"

const root = process.cwd()
const dir = await mkdtemp(join(tmpdir(), "carto-installed-"))
function run(args: string[], cwd: string, env = process.env) {
  const result = Bun.spawnSync([process.execPath, ...args], { cwd, env, stdout: "inherit", stderr: "inherit" })
  if (result.exitCode !== 0) throw Error(`Failed: bun ${args.join(" ")}`)
}
try {
  run(["pm", "pack", "--filename", join(dir, "carto.tgz")], root)
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, dependencies: { "opencode-carto": "file:./carto.tgz" } }),
  )
  run(["install", "--ignore-scripts"], dir)
  run(
    ["-e", 'import plugin from "opencode-carto"; if (plugin.id !== "opencode-carto") throw Error("Wrong plugin id")'],
    dir,
  )
  const entry = Bun.resolveSync("opencode-carto", dir)
  run(["test", "test/index.test.ts"], root, { ...process.env, CARTO_TEST_INSTALLED: pathToFileURL(entry).href })
  if (process.argv.includes("--host")) run(["bench/host.ts", join(dir, "node_modules", "opencode-carto")], root)
  if (process.argv[2] === "--live") {
    const versions = process.argv.slice(3)
    if (!versions.length) throw Error("Specify at least one OpenCode V2 version")
    for (const version of versions) run(["bench/live.mjs", join(dir, "node_modules", "opencode-carto"), version], root)
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
