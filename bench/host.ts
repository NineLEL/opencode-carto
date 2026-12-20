import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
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
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ plugins: [process.cwd()] }))
  const result = Bun.spawnSync(["opencode", "debug", "agents", "--standalone"], { cwd, env, timeout: 60000 })
  if (result.exitCode !== 0) throw Error("Standalone OpenCode failed")
  const agent = JSON.parse(result.stdout.toString()).find((a: { id: string }) => a.id === "carto")
  if (agent?.mode !== "subagent" || !agent.system.includes("call-tree")) throw Error("Expected local Carto agent")
  console.log({ agent: agent.id, mode: agent.mode, steps: agent.steps })
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
}
