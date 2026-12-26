import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { join } from "node:path"
import { SAFE_GIT_ARGS, TEST_FILE } from "./git"
import type { GraphFile, GraphHit } from "./graph"

const git = promisify(execFile)
const diffArgs = ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"]
function command(cwd: string, signal: AbortSignal, args: string[]) {
  signal.throwIfAborted()
  return git("git", [...SAFE_GIT_ARGS, "--literal-pathspecs", ...args], {
    cwd,
    signal,
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 4194304,
  }).then((r) => r.stdout)
}

type Change = { status: "modified" | "added" | "renamed" | "deleted" | "untracked"; previous?: string }
export type Comparison = { commit: string; files: Map<string, Change>; paths: Set<string> }

export async function comparison(base: string, ref: string, signal: AbortSignal): Promise<Comparison | undefined> {
  // Resolve once, then use only the immutable object id for every file.
  if (ref.length > 200 || !/^[\w][\w./-]*(?:~\d{1,6})?$/.test(ref) || ref.includes("..") || ref.includes("//")) return
  const commit = (await command(base, signal, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return
  const [tracked, untracked] = await Promise.all([
    command(base, signal, [...diffArgs, "--name-status", "-z", commit, "--", "."]),
    command(base, signal, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
  ])
  const files = new Map<string, Change>(),
    paths = new Set<string>()
  const parts = tracked.split("\0")
  for (let i = 0; i < parts.length - 1;) {
    const status = parts[i++][0],
      old = parts[i++]
    paths.add(old)
    if (status === "R") {
      const file = parts[i++]
      files.set(file, { status: "renamed", previous: old })
      paths.add(file)
    } else files.set(old, { status: status === "D" ? "deleted" : status === "A" ? "added" : "modified" })
  }
  for (const file of untracked.split("\0"))
    if (file) {
      files.set(file, { status: "untracked" })
      paths.add(file)
    }
  return { commit, files, paths }
}

type Root = { file: string; line: number; symbol: string }
interface Review {
  base: string
  diff: Comparison
  graph: GraphFile[]
  visibleChanges: Set<string>
  signal: AbortSignal
  authorize(action: "read", path: string): Promise<void>
  wildcard: boolean
  matches(name: string): boolean
  targetFile?: string
  kinds: Set<string>
  exportedOnly: boolean
  unavailable(): void
}

function row(root: Root, kind: string, detail: string, score: number, conf: GraphHit["conf"] = "D"): GraphHit {
  return { ...root, kind, score, conf, text: `${conf} ${root.file}:${root.line} ${detail}` }
}

// Compare simple declaration headers only. Body edits on the declaration line
// must not be reported as signature edits. Keep this evidence heuristic.
function signatures(patch: string) {
  const old = new Map<string, string>(),
    current = new Map<string, string>()
  for (const line of patch.split("\n")) {
    if (!/^[+-]/.test(line)) continue
    const header = line.slice(1).split(/=>|\{/)[0].trim().replace(/\s+/g, " ")
    const match = header.match(
      /^(?:(?:export|default|async|public|private|static|pub) )*(?:function|fn|def|func|const|let) ([$\w]+)\b.*\(.*\)/,
    )
    if (match) (line[0] === "+" ? current : old).set(match[1], header)
  }
  return new Set([...current.keys()].filter((name) => old.has(name) && old.get(name) !== current.get(name)))
}

export async function reviewDiff(input: Review) {
  const { base, diff, signal, graph, wildcard, matches, visibleChanges, authorize, targetFile, kinds, exportedOnly } =
    input
  const hits: GraphHit[] = [],
    roots: Root[] = []
  const ranges = new Map<string, [number, number][]>()
  let count = 0
  const deadline = performance.now() + 5000
  for (const { file, symbols } of graph) {
    const change = diff.files.get(file)
    if (!change || change.status === "deleted" || (targetFile && targetFile !== file)) continue
    const all = wildcard || matches(file)
    const root = { file, line: 1, symbol: file }
    const previous = change.previous && visibleChanges.has(change.previous) ? change.previous : undefined
    if (all && change.status !== "modified")
      hits.push(row(root, change.status, change.status + (previous ? ` from ${previous}` : ""), 109))
    let changed = new Set<string>()
    if (change.status === "modified" || previous) {
      if (++count > 128 || performance.now() > deadline) {
        input.unavailable()
        break
      }
      await authorize("read", join(base, file))
      if (previous) await authorize("read", join(base, previous))
      try {
        const patch = await command(base, signal, [
          ...diffArgs,
          "--unified=0",
          diff.commit,
          "--",
          file,
          ...(previous ? [previous] : []),
        ])
        changed = signatures(patch)
        const spans: [number, number][] = []
        for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
          const start = Number(m[3]),
            length = Number(m[4] ?? 1),
            line = Math.max(1, start)
          spans.push([line, Math.max(line, start + length - 1)])
          if (all) hits.push(row({ ...root, line, symbol: m[0] }, "hunk", `hunk ${m[0]}`, 103))
        }
        if (change.status === "modified") ranges.set(file, spans)
      } catch {
        signal.throwIfAborted()
        input.unavailable()
        continue
      }
    }
    if (TEST_FILE.test(file)) continue
    for (const s of symbols) {
      if (
        (!all && !matches(s.name)) ||
        (kinds.size && !kinds.has(s.kind ?? "function")) ||
        (exportedOnly && !s.exported)
      )
        continue
      if (s.end && ranges.has(file) && !ranges.get(file)!.some(([a, b]) => a <= s.end! && b >= s.line)) continue
      const symbol = { file, line: s.line, symbol: s.name }
      roots.push(symbol)
      if (changed.has(s.name)) hits.push(row(symbol, "signature", `signature changed? ${s.name}`, 110, "H"))
    }
  }
  return { hits, ranges, roots }
}

// A test can reach a changed symbol through an intermediate caller. Walk
// only the returned resolved edges, preserving the requested depth and scope.
export function testLinks(roots: Root[], edges: GraphHit[]) {
  const outgoing = new Map<string, string[]>(),
    linked = new Set<string>()
  const queue: string[] = []
  for (const edge of edges) {
    if (!edge.target || edge.conf !== "R" || !["calls", "tests"].includes(edge.kind)) continue
    const caller = `${edge.file}:${edge.symbol}`
    const list = outgoing.get(caller) ?? []
    list.push(edge.target)
    outgoing.set(caller, list)
    if (edge.kind === "tests") queue.push(edge.target)
  }
  for (const key of queue) {
    if (linked.has(key)) continue
    linked.add(key)
    for (const target of outgoing.get(key) ?? []) queue.push(target)
  }
  return roots
    .filter((r) => !linked.has(`${r.file}:${r.symbol}`))
    .map((r) =>
      row(r, "missing-test-link", `${r.symbol}: no resolved test link in scan; execution coverage unknown`, 65, "H"),
    )
}
