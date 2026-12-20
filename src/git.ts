import { execFile } from "node:child_process"
import { normalizePosix } from "./glob"

export interface StackFrame {
  file: string
  line: number
}

export async function getChangedFiles(root: string, signal: AbortSignal): Promise<Set<string>> {
  const changed = new Set<string>()
  if (signal.aborted) return changed
  return await new Promise<Set<string>>(resolve => {
    const child = execFile(
      "git",
      ["status", "--porcelain=v1", "-uall"],
      { cwd: root, timeout: 2000, maxBuffer: 65536, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(changed); return }
        for (const raw of stdout.split("\n")) {
          if (raw.length < 4) continue
          const entry = raw.slice(3).trim()
          const target = entry.includes(" -> ") ? entry.split(" -> ").pop()! : entry
          const clean = normalizePosix(target.replace(/^"|"$/g, ""))
          if (clean && !clean.startsWith("..") && !clean.includes("/../")) changed.add(clean)
        }
        resolve(changed)
      },
    )
    const onAbort = () => { child.kill(); resolve(changed) }
    signal.addEventListener("abort", onAbort, { once: true })
    child.on("close", () => signal.removeEventListener("abort", onAbort))
  })
}

export async function getCoChangedFiles(
  root: string,
  targets: string[],
  signal: AbortSignal,
  maxCommits = 50,
  matchByTerm = false,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (signal.aborted || !targets.length) return counts
  const normTargets = targets
    .map(t => normalizePosix(t).replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean)
  if (!normTargets.length) return counts
  const lowerTargets = normTargets.map(t => t.toLowerCase())
  const boundedCommits = Math.min(100, Math.max(1, Math.trunc(maxCommits)))
  return await new Promise<Map<string, number>>(resolve => {
    const child = execFile(
      "git",
      ["log", "--name-only", "--pretty=format:---", "-n", String(boundedCommits), "--no-merges"],
      { cwd: root, timeout: 1500, maxBuffer: 131072, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(counts); return }
        for (const block of stdout.split("---")) {
          const files = new Set<string>()
          for (const raw of block.split("\n")) {
            const clean = normalizePosix(raw.trim()).replace(/^\.\//, "")
            if (!clean || clean.startsWith("..") || clean.includes("/../") || clean.startsWith("/")) continue
            files.add(clean)
          }
          if (files.size < 2 || files.size > 40) continue
          const matched = new Set<string>()
          for (const file of files) {
            const lower = file.toLowerCase()
            for (let i = 0; i < normTargets.length; i++) {
              const t = normTargets[i]
              if (file === t || file.startsWith(t + "/") || (matchByTerm && lower.includes(lowerTargets[i]))) {
                matched.add(file)
                break
              }
            }
          }
          if (!matched.size) continue
          for (const file of files) {
            if (matched.has(file)) continue
            counts.set(file, (counts.get(file) ?? 0) + 1)
          }
        }
        resolve(counts)
      },
    )
    const onAbort = () => { child.kill(); resolve(counts) }
    signal.addEventListener("abort", onAbort, { once: true })
    child.on("close", () => signal.removeEventListener("abort", onAbort))
  })
}

export function parseStackTrace(query: string): StackFrame[] {
  const frames: StackFrame[] = []
  const seen = new Set<string>()
  for (const m of query.matchAll(/(?:^|[\s("'])((?:[\w.-]+[\\/])*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift)):(\d{1,6})(?::\d{1,6})?/g)) {
    const file = normalizePosix(m[1]).replace(/^\.\//, "")
    const line = Number(m[2])
    const key = `${file}:${line}`
    if (!seen.has(key) && line > 0 && frames.length < 6) {
      seen.add(key)
      frames.push({ file, line })
    }
  }
  return frames
}

export const ERROR_ORIGIN = /\b(?:throw\s+new\s+\w*Error|throw\s+|raise\s+\w*|panic\(|return\s+Err\(|Promise\.reject\(|new\s+[A-Z]\w*Error\()/
export const TEST_FILE = /(?:^|\/)(?:(?:__tests__|tests?|specs?|__mocks__|mocks?|fixtures?)\/|test_[^/]+\.py$)|_test\.(?:py|go|rs)$|\.(?:test|spec|mock|fixture)\./i
