import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

const cwd = mkdtempSync(join(tmpdir(), "carto-host-"))
try {
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: cwd,
    XDG_DATA_HOME: cwd,
    XDG_STATE_HOME: cwd,
    XDG_CACHE_HOME: cwd,
    OPENCODE_CONFIG_DIR: cwd,
    OPENCODE_CONFIG: join(cwd, "opencode.json"),
  }
  const plugin = resolve(process.argv[2] ?? process.cwd())
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [plugin] }))
  const version = Bun.spawnSync(["opencode", "--version"], { cwd, env, timeout: 30000 })
  if (version.exitCode !== 0) throw Error("OpenCode version unavailable")
  const result = Bun.spawnSync(["opencode", "debug", "agents", "--standalone"], { cwd, env, timeout: 60000 })
  if (result.exitCode !== 0) throw Error("Standalone OpenCode failed")
  const agents = JSON.parse(result.stdout.toString()).filter((a: { id: string }) => a.id === "carto")
  if (agents.length !== 1) throw Error(`Expected one Carto agent, found ${agents.length}`)
  const agent = agents[0]
  if (agent?.mode !== "subagent" || !agent.system.includes("call-tree")) throw Error("Expected local Carto agent")
  console.log({ host: version.stdout.toString().trim(), agent: agent.id, mode: agent.mode, steps: agent.steps })
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
}
