import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Run inside a real, standalone OpenCode server. Capture the installed tool
// while registering it with the host, so the test needs no model or API key.
async function probe(ctx) {
  const { default: carto } = await import(process.env.CARTO_PROBE_ENTRY)
  const { default: check } = await import("node:assert/strict")
  const { writeFile } = await import("node:fs/promises")
  const result = { passed: [] }
  let tool, cleanup, rejected
  const permission = {
    async assert(request) {
      try {
        await ctx.permission.assert(request)
      } catch (error) {
        if (request.action === "read" && request.sessionID === process.env.CARTO_PROBE_DENIED) rejected = error
        throw error
      }
    },
  }
  const toolContext = Object.create(ctx.tool)
  toolContext.transform = (transform) =>
    ctx.tool.transform((editor) => {
      const wrapper = Object.create(editor)
      wrapper.add = (definition) => {
        if (definition.name === "carto") tool = definition
        return editor.add(definition)
      }
      transform(wrapper)
    })
  const count = async () => {
    const tools = await ctx.tool.list()
    const agents = await ctx.agent.list()
    return [tools, agents].map((list) => (list.data ?? list).filter((item) => item.id === "carto").length)
  }
  try {
    check.deepEqual(await count(), [0, 0])
    cleanup = await carto.setup({ ...ctx, tool: toolContext, permission })
    check.deepEqual(await count(), [1, 1])
    result.passed.push("tool and agent")
    const query = { query: "Who calls save?", format: "json", scope: "src" }
    const call = async (input, signal = AbortSignal.timeout(15000), sessionID = process.env.CARTO_PROBE_SESSION) => {
      const response = await tool.execute(input, {
        agent: "build",
        sessionID,
        messageID: "msg_carto000000000000000000000",
        id: "call_carto",
        signal,
      })
      return JSON.parse(response.content)
    }
    const answer = await call(query)
    result.answer = answer
    check.equal(answer.stop, "complete")
    check.deepEqual(
      answer.hits.map((h) => [h.file, h.line, h.col, h.target, h.conf]),
      [["src/app.ts", 2, 23, "src/api.ts:save", "R"]],
    )
    result.passed.push("caller")
    // A second session denies the same query, even after an authorized read.
    await check.rejects(call(query, undefined, process.env.CARTO_PROBE_DENIED), (error) => {
      result.denial = String(error)
      return rejected !== undefined && rejected === error
    })
    result.passed.push("denied read")
    await check.rejects(call(query, AbortSignal.abort(Error("cancel test"))), /cancel test/)
    result.passed.push("cancellation")
    await ctx.tool.reload()
    await ctx.agent.reload()
    check.deepEqual(await count(), [1, 1])
    check.deepEqual((await call(query)).hits, answer.hits)
    result.passed.push("reload")
    await cleanup()
    cleanup = undefined
    check.deepEqual(await count(), [0, 0])
    result.passed.push("cleanup")
  } catch (error) {
    result.error = String(error)
  } finally {
    await cleanup?.()
    await writeFile(process.env.CARTO_PROBE_REPORT, JSON.stringify(result))
  }
}

const [directory, version] = process.argv.slice(2)
assert.ok(
  directory && /^2\.\d+\.\d+$/.test(version),
  "Usage: bun bench/live.mjs <installed package directory> <V2 version>",
)
const plugin = resolve(directory)
const root = await mkdtemp(join(await realpath(tmpdir()), "carto-live-"))
const cwd = join(root, "fixture")
const home = join(root, "home")
const driver = join(root, "driver")
const bin = `@opencode/cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const binary = join(root, "node_modules", bin, "bin", process.platform === "win32" ? "opencode.exe" : "opencode")
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|systemroot|windir|systemdrive|comspec|tmp|temp|tmpdir|lang)$/i.test(k),
    ),
  ),
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  XDG_CONFIG_HOME: home,
  XDG_DATA_HOME: home,
  XDG_STATE_HOME: home,
  XDG_CACHE_HOME: home,
  OPENCODE_CONFIG: join(cwd, "opencode.json"),
  CARTO_PROBE_ENTRY: pathToFileURL(join(plugin, "dist", "index.js")).href,
  CARTO_PROBE_REPORT: join(root, "result.json"),
}
async function host(...args) {
  const p = Bun.spawn([binary, ...args], { cwd, env, timeout: 90000, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [code, output, error] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  assert.equal(code, 0, `${args[0]} failed: ${error.slice(-600)}`)
  for (const line of error.split("\n")) if (/failed to load plugin/.test(line)) console.error(line.slice(-500))
  return output.trim()
}
const configure = (plugins) => writeFile(env.OPENCODE_CONFIG, JSON.stringify({ plugins }))
const sessions = []
async function session(effect) {
  const permissions = [
    { action: "glob", resource: "*", effect: "allow" },
    { action: "read", resource: "*", effect },
  ]
  const response = JSON.parse(
    await host(
      "api",
      "post",
      "/api/session",
      "--data",
      JSON.stringify({ title: "Carto QA", permissions }),
      "--standalone",
    ),
  )
  const id = response.data.id
  assert.match(id, /^ses_[a-zA-Z0-9]+$/)
  sessions.push(id)
  return id
}
try {
  await Promise.all([mkdir(home), mkdir(driver), mkdir(join(cwd, "src"), { recursive: true })])
  await Promise.all([
    writeFile(join(cwd, "src/api.ts"), "export function save() {}"),
    writeFile(join(cwd, "src/app.ts"), "import {save} from './api'\nexport function run(){save()}"),
    writeFile(join(root, "package.json"), JSON.stringify({ private: true, dependencies: { [bin]: version } })),
    writeFile(
      join(driver, "package.json"),
      JSON.stringify({ name: "carto-probe", type: "module", exports: "./index.js" }),
    ),
    writeFile(
      join(driver, "index.js"),
      `import { Plugin } from '@opencode/plugin'; export default Plugin.define({ id: 'carto-probe', setup: ${probe.toString()} })`,
    ),
    configure([]),
  ])
  const install = Bun.spawnSync([process.execPath, "install", "--ignore-scripts"], { cwd: root, timeout: 180000 })
  assert.equal(install.exitCode, 0, install.stderr.toString())
  assert.equal(await host("--version"), `opencode v${version}`)
  try {
    env.CARTO_PROBE_SESSION = await session("allow")
    env.CARTO_PROBE_DENIED = await session("deny")
    await configure([plugin])
    const agents = JSON.parse(await host("debug", "agents", "--standalone", "--print-logs"))
    const registered = agents.filter((agent) => agent.id === "carto").map((agent) => agent.mode)
    console.log(JSON.stringify({ version, registered }))
    await configure([driver])
    await host("debug", "agents", "--standalone", "--print-logs")
    const report = JSON.parse(await readFile(env.CARTO_PROBE_REPORT, "utf8"))
    console.log(JSON.stringify({ os: process.platform, version, ...report }))
    assert.equal(report.error, undefined)
    assert.equal(report.passed.length, 6)
    assert.deepEqual(registered, ["subagent"])
  } finally {
    await configure([])
    for (const id of sessions) await host("api", "delete", `/api/session/${id}`, "--standalone")
  }
} finally {
  await removeFixture()
}

async function removeFixture() {
  // A Windows host can exit before its database and executable locks clear.
  // Bun can return EBUSY even with recursive rm's maxRetries set.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(root, { recursive: true, force: true })
      break
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 10 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code))
        throw error
      await Bun.sleep(Math.min(2000, 100 * 2 ** attempt))
    }
  }
}
