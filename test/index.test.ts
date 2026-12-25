import { expect, test } from "bun:test"
import { Agent, type Plugin } from "@opencode/plugin"
import sourcePlugin from "../src/index"

const installed = process.env.CARTO_TEST_INSTALLED
const plugin: typeof sourcePlugin = installed ? (await import(installed)).default : sourcePlugin

type Editor<T extends (callback: (editor: any) => void) => unknown> = Parameters<Parameters<T>[0]>[0]
type ToolEditor = Editor<Plugin.Context["tool"]["transform"]>
type AgentEditor = Editor<Plugin.Context["agent"]["transform"]>
type Request = { agent: string; options: { maxTokens?: number }; tools: Record<string, unknown> }

function fixture(guidance?: string, existing = false, extraAllowedTools?: string[]) {
  const agent = Agent.Info.default(Agent.ID.make("carto")) as Agent.Info
  const disposed: string[] = []
  const registration = (id: string) => ({
    dispose: async () => {
      disposed.push(id)
    },
  })
  let hook!: (input: Request) => void
  let tool!: NonNullable<ReturnType<ToolEditor["get"]>>
  const checks: string[] = []
  const ctx = {
    options: { guidance, extraAllowedTools },
    location: { directory: process.cwd() },
    permission: {
      assert: async ({ action }: { action: string }) => {
        checks.push(action)
      },
    },
    tool: {
      transform: async (cb: (editor: ToolEditor) => void) => {
        cb({
          list: () => [],
          get: () => undefined,
          namespace() {},
          update() {},
          remove() {},
          add: (value) => {
            tool = { ...value, id: value.name } as typeof tool
          },
        })
        return registration("tool")
      },
    },
    agent: {
      transform: async (cb: (editor: AgentEditor) => void) => {
        cb({
          get: () => (existing ? agent : undefined) as ReturnType<AgentEditor["get"]>,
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
    get hook() {
      return hook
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
