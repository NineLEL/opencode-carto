import { lstat, open, opendir, realpath } from "node:fs/promises"
import { join } from "node:path"

export interface Query {
  query: string
  scope?: string
  intent?: "understand" | "extend" | "debug" | "test"
  zoom?: 0 | 1 | 2
  steps?: number
  bytes?: number
}

type Candidate = { path: string; directory: boolean; score: number }
type Hit = { text: string; score: number }
type Authorize = (action: "glob" | "read", path: string) => Promise<void>

const ignored = /^(node_modules|vendor|dist|build|coverage|target|__pycache__|out|generated)$/i
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift)$/i
const entry = /(?:^|\/)(?:index|main|mod|app|server|bootstrap|cli|__main__)\./i
const safe = (name: string) => /^[\p{L}\p{N}_@()\[\]+-][\p{L}\p{N}_.@()\[\]+ -]{0,119}$/u.test(name) && !ignored.test(name)
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const limit = (n: number | undefined, min: number, max: number, fallback: number) =>
  n !== undefined && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback

export async function map(root: string, input: Query, authorize: Authorize, signal: AbortSignal) {
  const steps = limit(input.steps, 1, 64, 24)
  const bytes = limit(input.bytes, 128, 2048, 768)
  const zoom = input.zoom ?? 1
  if ((input.scope?.length ?? 0) > 512) return "STOP invalid_scope"
  const parts = input.scope ? input.scope.split("/") : []
  if (parts.length > 8 || !parts.every(safe)) return "STOP invalid_scope"
  const terms = [...new Set(input.query.slice(0, 200).toLowerCase().match(/[\p{L}\p{N}_]+/gu))]
    .filter(term => !/^(how|what|where|does|the|is|a|an|in|to|find|work|and|for|of|are|which)$/.test(term)).slice(0, 8)
  const matches = (text: string) => terms.filter(term => text.toLowerCase().includes(term)).length
  const focus = {
    understand: entry,
    debug: /error|fail|validat|guard|check/i,
    extend: /register|plugin|factory|interface|adapter/i,
    test: /test|spec|fixture/i,
  }[input.intent ?? "understand"]
  const score = (path: string) => matches(path) * 12 + (focus.test(path) ? 8 : 0) +
    (entry.test(path) ? 4 : 0) + (/^(src|lib|packages|app|cmd)$/.test(path) ? 10 : 0) - path.split("/").length
  const queue: Candidate[] = [{ path: parts.join("/"), directory: true, score: 0 }]
  const hits: Hit[] = []
  let used = 0
  let partial = false
  const base = await realpath(root)
  let scope = base
  for (const part of parts) {
    signal.throwIfAborted()
    scope = join(scope, part)
    await authorize("glob", scope)
    const stat = await lstat(scope).catch(() => undefined)
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return "STOP invalid_scope"
  }

  while (queue.length && used < steps) {
    signal.throwIfAborted()
    queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
    const item = queue.shift()!
    used++
    const full = join(base, item.path)
    await authorize(item.directory ? "glob" : "read", full)
    try {
      if (await realpath(full) !== full) {
        partial = true
        continue
      }
      if (item.directory) {
        let count = 0
        for await (const child of await opendir(full)) {
          signal.throwIfAborted()
          if (++count > 256) {
            partial = true
            break
          }
          if (!safe(child.name) || child.isSymbolicLink()) continue
          const path = item.path ? `${item.path}/${child.name}` : child.name
          const directory = child.isDirectory()
          if (!directory && (!child.isFile() || !source.test(path) || /\.(min|generated)\./i.test(path))) continue
          const priority = score(path)
          if (zoom === 0 || (!directory && (matches(path) || (!terms.length && (entry.test(path) || focus.test(path)))))) {
            const role = directory ? "/ directory" : entry.test(path) ? ":1 entry candidate" : ":1 source"
            hits.push({ text: `${directory || !entry.test(path) ? "D" : "H"} ${path}${role}`, score: priority })
          }
          if (directory || zoom > 0) queue.push({ path, directory, score: priority })
        }
        if (queue.length > 512) {
          queue.sort((a, b) => b.score - a.score || compare(a.path, b.path))
          queue.length = 512
          partial = true
        }
        continue
      }
      const handle = await open(full, "r")
      const buffer = Buffer.alloc(32769)
      const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
      if (bytesRead > 32768) partial = true
      if (buffer.subarray(0, bytesRead).includes(0)) continue
      const lines = buffer.toString("utf8", 0, Math.min(bytesRead, 32768)).split("\n")
      for (const [i, raw] of lines.entries()) {
        const line = raw.trim().slice(0, 512)
        if (!line || /^(\/\/|\/\*|\*|#)/.test(line)) continue
        const decl = /^(?:(?:export|default|public|pub|async|static|abstract)\s+)*(function|class|interface|const|let|def|fn|func|struct|type|enum|trait|mod)\s+([\w$]{1,64})\b/.exec(line)
        const name = decl?.[2]
        const weight = item.score + (focus.test(line) ? 6 : 0)
        const topLevel = raw === raw.trimStart() && (!/^(const|let)$/.test(decl?.[1] ?? "") || line.startsWith("export "))
        if (name && (matches(name) || (topLevel && (matches(item.path) || (!terms.length && entry.test(item.path)))) || (!terms.length && name === "main"))) {
          hits.push({ text: `H ${item.path}:${i + 1} ${decl[1]} ${name}`, score: weight + 10 + matches(name) * 48 })
        } else if (zoom === 2) {
          const call = [...line.matchAll(/\b([a-zA-Z_$][\w$]{0,63})\s*\(/g)].find(m => matches(m[1]) && m[1] !== name)
          if (call) {
            const member = line[call.index! - 1] === "."
            hits.push({ text: `H ${item.path}:${i + 1} calls? ${call[1]}`, score: weight + (member ? 16 : 32) })
          }
        }
      }
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }
  signal.throwIfAborted()
  const rows: string[] = []
  let remaining = bytes - 56
  let omitted = false
  for (const hit of hits.sort((a, b) => b.score - a.score || compare(a.text, b.text))) {
    const cost = Buffer.byteLength(hit.text) + 1
    if (cost > remaining || rows.length >= 12) {
      omitted = true
      continue
    }
    rows.push(hit.text)
    remaining -= cost
  }
  const stop = queue.length ? "steps" : partial ? "partial" : omitted ? "output" : rows.length ? "complete" : "no_matches"
  return [...rows, `STOP ${stop} ${used}/${steps}${omitted ? " clipped" : ""}`].join("\n")
}
