import { expect, test } from "bun:test"
import { Agent, type Plugin } from "@opencode/plugin"
import sourcePlugin from "../src/index"

const installed = process.env.CARTO_TEST_INSTALLED
const plugin: typeof sourcePlugin = installed ? (await import(installed)).default : sourcePlugin

type Editor<T extends (callback: (editor: any) => void) => unknown> = Parameters<Parameters<T>[0]>[0]
type ToolEditor = Editor<Plugin.Context["tool"]["transform"]>
type AgentEditor = Editor<Plugin.Context["agent"]["transform"]>
type Request = { agent: string; options: { maxTokens?: number }; tools: Record<string, unknown> }

type ToolAfterEvent = {
  tool: string
  sessionID: string
  agent: string
  input: unknown
  status: "completed" | "error"
  result?: { content?: unknown }
}

type FullFixtureOptions = {
  guidance?: string
  existing?: boolean
  extraAllowedTools?: string[]
  annotateSearchTools?: boolean
  nudge?: boolean
  registerSkill?: boolean
  withFullHost?: boolean
  existingSkill?: boolean
}

function fixture(guidance?: string, existing = false, extraAllowedTools?: string[], opts?: FullFixtureOptions) {
  const agent = Agent.Info.default(Agent.ID.make("carto")) as Agent.Info
  const disposed: string[] = []
  const registration = (id: string) => ({
    dispose: async () => {
      disposed.push(id)
    },
  })
  let hook!: (input: Request) => void
  let toolAfterHook: ((event: ToolAfterEvent) => void) | undefined
  let tool!: NonNullable<ReturnType<ToolEditor["get"]>>
  const updatedTools: Record<string, { description: string }> = {
    grep: { description: "Search file contents with ripgrep." },
    glob: { description: "Find files matching a glob pattern." },
  }
  const skills: Record<
    string,
    { id: string; name: string; description?: string; autoinvoke?: boolean; content: string }
  > = opts?.existingSkill
    ? { "carto-navigation": { id: "carto-navigation", name: "carto-navigation", content: "custom" } }
    : {}
  const checks: string[] = []
  const toolApi: Record<string, unknown> = {
    transform: async (cb: (editor: ToolEditor) => void) => {
      cb({
        list: () => [],
        get: () => undefined,
        namespace() {},
        update(id, fn) {
          const entry = updatedTools[id]
          if (entry) fn(entry as unknown as Parameters<typeof fn>[0])
        },
        remove() {},
        add: (value) => {
          tool = { ...value, id: value.name } as typeof tool
        },
      })
      return registration("tool")
    },
  }
  if (opts?.withFullHost) {
    toolApi.hook = async (name: string, callback: (event: ToolAfterEvent) => void) => {
      expect(name).toBe("execute.after")
      toolAfterHook = callback
      return registration("tool.after")
    }
  }
  const ctx = {
    options: {
      guidance: opts?.guidance ?? guidance,
      extraAllowedTools: opts?.extraAllowedTools ?? extraAllowedTools,
      annotateSearchTools: opts?.annotateSearchTools,
      nudge: opts?.nudge,
      registerSkill: opts?.registerSkill,
    },
    location: { directory: process.cwd() },
    permission: {
      assert: async ({ action }: { action: string }) => {
        checks.push(action)
      },
    },
    tool: toolApi,
    ...(opts?.withFullHost
      ? {
          skill: {
            transform: async (cb: (editor: { get?: (id: string) => unknown; add: (skill: any) => void }) => void) => {
              cb({
                get: (id: string) => skills[id],
                add: (skill) => {
                  skills[String(skill.id)] = skill
                },
              })
              return registration("skill")
            },
          },
        }
      : {}),
    agent: {
      transform: async (cb: (editor: AgentEditor) => void) => {
        cb({
          get: () => ((opts?.existing ?? existing) ? agent : undefined) as ReturnType<AgentEditor["get"]>,
          list: () => [],
          default: () => {
            throw Error("Unexpected default agent update")
          },
          remove: () => {
            throw Error("Unexpected agent removal")
          },
          update(id, update) {
            expect(id).toBe("carto")
            update(agent as Parameters<typeof update>[0])
          },
        })
        return registration("agent")
      },
    },
    session: {
      hook: async (name: string, callback: typeof hook) => {
        expect(name).toBe("context")
        hook = callback
        return registration("context")
      },
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    agent,
    disposed,
    checks,
    updatedTools,
    skills,
    get hook() {
      return hook
    },
    get toolAfterHook() {
      return toolAfterHook
    },
    get tool() {
      return tool
    },
  }
}

test("registers a read-only child, runs the permission-checked tool and cleans up", async () => {
  const f = fixture()
  const cleanup = await plugin.setup(f.ctx)
  expect(f.agent.mode).toBe("subagent")
  expect(f.agent.steps).toBe(8)
  expect(f.agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
  expect(f.agent.permissions.filter((p) => p.effect === "allow").map((p) => p.action)).toEqual([
    "carto",
    "read",
    "glob",
    "grep",
  ])
  expect(f.tool.name).toBe("carto")
  const props = (f.tool.input as { properties: Record<string, unknown> }).properties
  for (const key of ["depth", "shards", "format", "peek", "since", "checkStale", "adaptive", "cochange"]) {
    expect(key in props).toBe(true)
  }
  const result = await f.tool.execute({ query: "map", scope: "src" }, {
    signal: AbortSignal.timeout(5000),
  } as Parameters<typeof f.tool.execute>[1])
  expect(result.content).toContain("function map")
  const question = await f.tool.execute(
    { query: "Who calls loadCartoConfig?", scope: "src", format: "json", preset: "full" },
    { signal: AbortSignal.timeout(10000) } as Parameters<typeof f.tool.execute>[1],
  )
  expect(JSON.parse(String(question.content)).hits).toContainEqual(
    expect.objectContaining({ file: "src/map.ts", target: "src/config.ts:loadCartoConfig" }),
  )
  const trace = await f.tool.execute(
    { query: "loadCartoConfig", intent: "trace", scope: "src", format: "json", bytes: 2048 },
    { signal: AbortSignal.timeout(5000) } as Parameters<typeof f.tool.execute>[1],
  )
  expect(trace.content).toContain("execute calls src/map.ts:map")
  expect(f.checks).toContain("read")
  expect(f.checks).toContain("glob")
  await cleanup!()
  await cleanup!()
  expect(f.disposed).toEqual(["context", "agent", "tool"])
}, 30000)

test("limits only Carto, supports extraAllowedTools, and preserves reasoning maxTokens", async () => {
  const f = fixture(undefined, false, ["custom_reader"])
  await plugin.setup(f.ctx)
  expect(f.agent.permissions.filter((p) => p.effect === "allow").map((p) => p.action)).toEqual([
    "carto",
    "read",
    "glob",
    "grep",
    "custom_reader",
  ])
  for (const [agent, before, after] of [
    ["carto", 1024, 512],
    ["carto", 64, 64],
    ["build", 2048, 2048],
  ] as const) {
    const request: Request & { messages: string[] } = {
      agent,
      options: { maxTokens: before },
      tools: { carto: {}, custom_reader: {}, edit: {}, shell: {}, subagent: {} },
      messages: ["unchanged"],
    }
    f.hook(request)
    expect(request.options.maxTokens).toBe(after)
    expect(Object.keys(request.tools)).toEqual(
      agent === "carto" ? ["carto", "custom_reader"] : ["carto", "custom_reader", "edit", "shell", "subagent"],
    )
    expect(request.messages).toEqual(["unchanged"])
  }
  const thinkingReq = {
    agent: "carto",
    options: { maxTokens: 4096, thinking: { budgetTokens: 2048 } },
    tools: { carto: {}, edit: {} },
  } as unknown as Request
  f.hook(thinkingReq)
  expect(thinkingReq.options.maxTokens).toBe(4096)
})

test("navigation guidance is optional, scoped to available tools and idempotent", async () => {
  for (const mode of [undefined, "balanced", "preferred", "passive"]) {
    const f = fixture(mode)
    const cleanup = await plugin.setup(f.ctx)
    const original = { type: "text", text: "Respect project instructions" }
    const system = [original]
    const request = { agent: "build", options: { maxTokens: 900 }, tools: { grep: {}, carto: {} }, system }
    f.hook({ ...request, tools: { grep: {} } } as Request)
    f.hook({ ...request, agent: "carto", options: {}, tools: { carto: {} } } as Request)
    expect(system).toEqual([original])
    f.hook(request)
    f.hook(request)
    expect(system[0]).toBe(original)
    expect(system.length).toBe(mode === "passive" ? 1 : 2)
    if (mode !== "passive") {
      expect(system[1].text).toContain("user and project instructions")
      expect(system[1].text.startsWith("Start repository exploration")).toBe(mode === "preferred")
    }
    expect(request.options.maxTokens).toBe(900)
    expect(Object.keys(request.tools)).toEqual(["grep", "carto"])
    await cleanup!()
  }
})

test("rolls back earlier registrations if setup fails", async () => {
  const f = fixture()
  Object.assign(f.ctx.session, {
    hook: async () => {
      throw new Error("failed")
    },
  })
  await expect(Promise.resolve(plugin.setup(f.ctx))).rejects.toThrow("failed")
  expect(f.disposed).toEqual(["agent", "tool"])
})

test("guidance modes register a query-only tool and preserve project agents", async () => {
  for (const mode of [undefined, "passive", "balanced", "preferred"]) {
    const f = fixture(mode, true)
    const original = structuredClone(f.agent)
    const cleanup = await plugin.setup(f.ctx)
    expect(f.agent).toEqual(original)
    expect(f.tool.input).toMatchObject({ required: ["query"] })
    expect(f.tool.description).toContain("carto subagent")
    expect(f.tool.description?.startsWith("Start repository navigation")).toBe(mode === "preferred")
    expect(f.tool.description?.includes("user and project instructions")).toBe(mode !== "passive")
    const request = { agent: "carto", options: { maxTokens: 900 }, tools: { custom: {} } }
    f.hook(request)
    expect(request).toEqual({ agent: "carto", options: { maxTokens: 900 }, tools: { custom: {} } })
    await cleanup!()
  }
})

test("the registered tool handles a bare question, denied reads and cancellation across reloads", async () => {
  const f = fixture()
  const call = (signal: AbortSignal) => ({ signal, sessionID: "test" }) as Parameters<typeof f.tool.execute>[1]
  const cleanup = await plugin.setup(f.ctx)
  expect(
    (await f.tool.execute({ query: "What calls this function?" }, call(AbortSignal.timeout(5000)))).content,
  ).toContain("Name the symbol")
  await cleanup!()
  const dispose = await plugin.setup(f.ctx)
  const input = { query: "Who calls loadCartoConfig?", scope: "src" }
  Object.assign(f.ctx.permission, {
    assert: async ({ action }: { action: string }) => {
      if (action === "read") throw Error("read denied")
    },
  })
  await expect(Promise.resolve(f.tool.execute(input, call(AbortSignal.timeout(5000))))).rejects.toThrow("read denied")
  await expect(Promise.resolve(f.tool.execute(input, call(AbortSignal.abort(Error("cancelled")))))).rejects.toThrow(
    "cancelled",
  )
  await dispose!()
  expect(f.disposed).toEqual(["context", "agent", "tool", "context", "agent", "tool"])
})

test("reorders schema with query first, includes bare-call inline peek, and annotates grep/glob", async () => {
  const f = fixture("balanced", false, undefined, { withFullHost: true })
  const cleanup = await plugin.setup(f.ctx)
  const keys = Object.keys((f.tool.input as { properties: Record<string, unknown> }).properties)
  expect(keys.slice(0, 4)).toEqual(["query", "scope", "intent", "targetFile"])
  expect(f.tool.options?.codemode).toEqual({ pinned: true, idempotent: true })
  expect(f.updatedTools.grep.description).toContain("`carto`")
  expect(f.updatedTools.glob.description).toContain("`carto`")
  expect(f.skills["carto-navigation"]?.autoinvoke).toBe(false)

  // Bare text query gets inline peek context (default peek: 1, bytes: 1024), while peek: 0 disables it.
  const call = { signal: AbortSignal.timeout(10000), sessionID: "peek-test" } as Parameters<typeof f.tool.execute>[1]
  const bare = String((await f.tool.execute({ query: "Who calls loadCartoConfig?", scope: "src" }, call)).content)
  expect(bare).toContain("src/map.ts:")
  expect(bare).toContain("| ")
  const noPeek = String(
    (await f.tool.execute({ query: "Who calls loadCartoConfig?", scope: "src", peek: 0 }, call)).content,
  )
  expect(noPeek).toContain("src/map.ts:")
  expect(noPeek).not.toContain("| ")

  await cleanup!()
  expect(f.disposed).toEqual(["context", "tool.after", "skill", "agent", "tool"])
}, 30000)

test("passive mode and opt-out flags leave grep/glob, skill, and nudge hooks untouched", async () => {
  const passive = fixture("passive", false, undefined, { withFullHost: true })
  const cleanupPassive = await plugin.setup(passive.ctx)
  expect(passive.updatedTools.grep.description).not.toContain("carto")
  expect(passive.updatedTools.glob.description).not.toContain("carto")
  expect(passive.skills["carto-navigation"]).toBeUndefined()
  expect(passive.toolAfterHook).toBeUndefined()
  expect(passive.tool.options?.codemode).toEqual({ pinned: false, idempotent: true })
  await cleanupPassive!()

  const optedOut = fixture("preferred", false, undefined, {
    withFullHost: true,
    annotateSearchTools: false,
    nudge: false,
    registerSkill: false,
  })
  const cleanupOpt = await plugin.setup(optedOut.ctx)
  expect(optedOut.updatedTools.grep.description).not.toContain("carto")
  expect(optedOut.skills["carto-navigation"]).toBeUndefined()
  expect(optedOut.toolAfterHook).toBeUndefined()
  await cleanupOpt!()
})

test("execute.after hook nudges on grep/glob loops, resets on carto, and respects rate limits", async () => {
  const f = fixture("preferred", false, undefined, { withFullHost: true })
  const cleanup = await plugin.setup(f.ctx)
  expect(f.skills["carto-navigation"]?.autoinvoke).toBe(true)
  expect(f.toolAfterHook).toBeDefined()
  const after = f.toolAfterHook!

  // In preferred mode, a symbol-shaped grep nudges immediately with the extracted symbol.
  const first: ToolAfterEvent = {
    tool: "grep",
    sessionID: "s1",
    agent: "build",
    input: { pattern: "loadCartoConfig\\(" },
    status: "completed",
    result: { content: "src/map.ts:235: loadCartoConfig()" },
  }
  after(first)
  expect(String(first.result?.content)).toContain("[carto tip]")
  expect(String(first.result?.content)).toContain("Who calls loadCartoConfig?")

  // Carto subagent itself is never nudged.
  const sub: ToolAfterEvent = {
    tool: "grep",
    sessionID: "s2",
    agent: "carto",
    input: { pattern: "loadCartoConfig" },
    status: "completed",
    result: { content: "match" },
  }
  after(sub)
  expect(String(sub.result?.content)).toBe("match")

  // In balanced mode, 1 grep does not nudge; 2 consecutive greps nudge; calling carto resets the streak.
  const fb = fixture("balanced", false, undefined, { withFullHost: true })
  const cleanupB = await plugin.setup(fb.ctx)
  const afterB = fb.toolAfterHook!
  const g1: ToolAfterEvent = {
    tool: "grep",
    sessionID: "s3",
    agent: "build",
    input: { pattern: "loadCartoConfig" },
    status: "completed",
    result: { content: "r1" },
  }
  afterB(g1)
  expect(String(g1.result?.content)).toBe("r1")
  afterB({ tool: "carto", sessionID: "s3", agent: "build", input: { query: "map" }, status: "completed", result: {} })
  const g2: ToolAfterEvent = {
    tool: "grep",
    sessionID: "s3",
    agent: "build",
    input: { pattern: "loadCartoConfig" },
    status: "completed",
    result: { content: "r2" },
  }
  afterB(g2)
  expect(String(g2.result?.content)).toBe("r2")
  const g3: ToolAfterEvent = {
    tool: "glob",
    sessionID: "s3",
    agent: "build",
    input: { pattern: "**/*.ts" },
    status: "completed",
    result: { content: "r3" },
  }
  afterB(g3)
  expect(String(g3.result?.content)).toContain("[carto tip]")

  // Existing skill is preserved.
  const existing = fixture("balanced", false, undefined, { withFullHost: true, existingSkill: true })
  const cleanupE = await plugin.setup(existing.ctx)
  expect(existing.skills["carto-navigation"]?.content).toBe("custom")

  await cleanupE!()
  await cleanupB!()
  await cleanup!()
})
